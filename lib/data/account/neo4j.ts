import { getGraphDatabase, getGraphDriver } from "@/lib/graph/driver"
import { forgetEnsuredGraphUser } from "@/lib/graph/ensure-user"
import { wipeGraphUsers } from "@/lib/graph/import/import-users"
import { LOCK_AND_BUMP_OWNER, LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { normalizeAccountId } from "./types"

/**
 * Remove a user's whole graph: owned boxes, items with their photos and value
 * points, tags, notifications to or from them, friendship, request and block
 * relationships, any other node linked to their `User` node, and the `User`
 * node itself. The graph counterpart of `ON DELETE CASCADE` from `auth.users`.
 *
 * Bulk removal runs in chunks (`wipeGraphUsers`, the importer's own wipe), so a
 * large collection never needs one huge transaction. A last statement then
 * takes the account lock, sweeps whatever a write that raced the chunks added,
 * and deletes the node. Every step matches nothing once it has run, so calling
 * this again after a partial failure finishes the job, and calling it for a
 * user with no graph is a no-op.
 */
export async function deleteGraphAccount(userId: string): Promise<void> {
  const id = normalizeAccountId(userId)
  await wipeGraphUsers(getGraphDriver(), getGraphDatabase(), [id])
  await writeRows(
    `${LOCK_OWNER}
     CALL (owner) {
       OPTIONAL MATCH (owner)--(attached)
       WHERE NOT attached:User
       OPTIONAL MATCH (attached)-[:HAS_PHOTO|HAS_VALUE]->(child)
       DETACH DELETE child, attached
     }
     DETACH DELETE owner`,
    { userId: id }
  )
  // ensureGraphUser caches ids it has seen; a cached id would never get its node back if the
  // account lives on (an Auth delete that failed after this), so forget this one. Callers may
  // pass the id in either case.
  forgetEnsuredGraphUser(id)
  forgetEnsuredGraphUser(userId)
}

/**
 * Mirror `DELETE /api/users/me/avatar` onto the `User` node: Postgres sets
 * `users.avatar_url` and `public_profiles.avatar_asset_id` to null. The
 * `public_profiles` update bumps `sharing_revision` through its statement
 * trigger, so this bumps it too. (Postgres skips the bump when the user has no
 * profile row; an extra bump only invalidates a cached shared page, a missing
 * one would leave it stale, so the graph always bumps.)
 */
export async function clearGraphAvatar(userId: string): Promise<void> {
  const id = normalizeAccountId(userId)
  await writeRows(
    `${LOCK_AND_BUMP_OWNER}
     REMOVE owner.avatar_url, owner.avatar_asset_id
     SET owner.updated_at = datetime()`,
    { userId: id }
  )
}

/** Profile fields an older route still writes to Postgres only. `undefined` leaves one alone, `null` removes it. */
export interface GraphProfileFields {
  name?: string
  avatar_url?: string | null
  avatar_asset_id?: string | null
  wishlist_link_enabled?: boolean
  wishlist_share_token?: string | null
}

const MIRRORED_PROFILE_FIELDS = [
  "name",
  "avatar_url",
  "avatar_asset_id",
  "wishlist_link_enabled",
  "wishlist_share_token",
] as const

/**
 * Copy profile fields onto the user's `User` node after a route changed them
 * in Postgres, so graph reads (public profile, share link, settings summary)
 * do not show the old values. Bumps the revision, as the Postgres triggers on
 * `users.name` and `user_settings` do. Property names come from the fixed
 * list above, never from a request.
 */
export async function mirrorGraphProfile(userId: string, fields: GraphProfileFields): Promise<void> {
  const set: Record<string, unknown> = {}
  const remove: string[] = []
  MIRRORED_PROFILE_FIELDS.forEach((key) => {
    const value = fields[key]
    if (value === undefined) return
    if (value === null) remove.push(key)
    else set[key] = value
  })
  if (Object.keys(set).length === 0 && remove.length === 0) return
  const removeClause = remove.length ? " REMOVE " + remove.map((key) => `owner.${key}`).join(", ") : ""
  await writeRows(`${LOCK_AND_BUMP_OWNER} SET owner += $set, owner.updated_at = datetime()${removeClause}`, {
    userId: normalizeAccountId(userId),
    set,
  })
}

/** What `PUT /api/settings` changes on the `User` node in neo4j mode. `undefined` leaves a field alone. */
export interface GraphProfileSettingsChange {
  /** Trimmed display name. */
  name?: string
  /** Avatar URL already saved to Postgres (Postgres owns avatars; the node keeps a copy). `null` removes it. */
  avatar_url?: string | null
  /** Switch the wishlist link on or off. A token is created when switching on with none stored. */
  wishlist_link_enabled?: boolean
  /** Replace the wishlist token with a new one. */
  regenerate_wishlist_token?: boolean
}

export interface GraphProfileSettingsResult {
  wishlist_link_enabled: boolean
  wishlist_share_token: string | null
}

/**
 * The `User` node is the record for the wishlist link and token in neo4j
 * mode, so the token is decided from the node's current value inside the same
 * locked statement that writes it: a new one when regenerating, a new one when
 * switching the link on with none stored, the stored one otherwise. (Deciding
 * from Postgres could overwrite a token only the graph has.)
 */
const SAVE_PROFILE_SETTINGS = `${LOCK_AND_BUMP_OWNER}
WITH owner,
  CASE
    WHEN $regenerate THEN $token
    WHEN $linkEnabled = true AND owner.wishlist_share_token IS NULL THEN $token
    ELSE owner.wishlist_share_token
  END AS token
SET owner.wishlist_share_token = token,
    owner.wishlist_link_enabled = CASE WHEN $linkEnabled IS NULL THEN owner.wishlist_link_enabled ELSE $linkEnabled END,
    owner.name = CASE WHEN $setName THEN $name ELSE owner.name END,
    owner.avatar_url = CASE WHEN $setAvatar THEN $avatarUrl ELSE owner.avatar_url END,
    owner.updated_at = datetime()
RETURN coalesce(owner.wishlist_link_enabled, false) AS linkEnabled, owner.wishlist_share_token AS token`

/** A fresh token collided with another user's (`user_wishlist_share_token`). */
function isTokenConstraintViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "Neo.ClientError.Schema.ConstraintValidationFailed" &&
    String((error as { message?: unknown }).message).indexOf("wishlist_share_token") >= 0
  )
}

const TOKEN_ATTEMPTS = 3

/**
 * Apply a settings save to the user's `User` node in one locked statement
 * (bumps the sharing revision). `newToken` makes a candidate token; one that
 * another user already holds fails the statement on the uniqueness constraint
 * and is retried with a fresh candidate. Throws when the node is missing.
 */
export async function saveGraphProfileSettings(
  userId: string,
  change: GraphProfileSettingsChange,
  newToken: () => string
): Promise<GraphProfileSettingsResult> {
  const id = normalizeAccountId(userId)
  for (let attempt = 1; ; attempt++) {
    try {
      const [row] = await writeRows(SAVE_PROFILE_SETTINGS, {
        userId: id,
        regenerate: change.regenerate_wishlist_token === true,
        linkEnabled: change.wishlist_link_enabled === undefined ? null : change.wishlist_link_enabled,
        token: newToken(),
        setName: change.name !== undefined,
        name: change.name ?? null,
        setAvatar: change.avatar_url !== undefined,
        avatarUrl: change.avatar_url ?? null,
      })
      if (!row) throw new Error("account: user has no graph node")
      return {
        wishlist_link_enabled: row.linkEnabled === true,
        wishlist_share_token: typeof row.token === "string" ? row.token : null,
      }
    } catch (error) {
      if (attempt < TOKEN_ATTEMPTS && isTokenConstraintViolation(error)) continue
      throw error
    }
  }
}
