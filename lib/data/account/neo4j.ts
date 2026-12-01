import { getGraphDatabase, getGraphDriver } from "@/lib/graph/driver"
import { resetEnsuredGraphUsers } from "@/lib/graph/ensure-user"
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
  // account lives on (an Auth delete that failed after this). The cache has no per-id eviction,
  // so clear it: each user then costs one indexed lookup again in this process.
  resetEnsuredGraphUsers()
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
