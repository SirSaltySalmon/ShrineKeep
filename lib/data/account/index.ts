import { getDataBackend } from "@/lib/data/backend"

/**
 * Account events that must reach the graph in neo4j mode. Accounts themselves
 * (Supabase Auth, `public.users`) stay on Supabase in both modes; in supabase
 * mode every function here does nothing, because Postgres cascades and the
 * existing updates already cover it.
 *
 * The Neo4j implementation is imported lazily so supabase-mode callers never
 * load the graph driver.
 */

/** Delete the user's whole graph (see `deleteGraphAccount`). Idempotent. */
export async function purgeAccountGraph(userId: string): Promise<void> {
  if (getDataBackend() !== "neo4j") return
  const { deleteGraphAccount } = await import("./neo4j")
  await deleteGraphAccount(userId)
}

/** Clear `avatar_url` and `avatar_asset_id` on the user's graph node. */
export async function mirrorAvatarCleared(userId: string): Promise<void> {
  if (getDataBackend() !== "neo4j") return
  const { clearGraphAvatar } = await import("./neo4j")
  await clearGraphAvatar(userId)
}

/** Copy profile fields a route just changed in Postgres onto the user's graph node. Does nothing in supabase mode. */
export async function mirrorProfileFields(
  userId: string,
  fields: import("./neo4j").GraphProfileFields
): Promise<void> {
  if (getDataBackend() !== "neo4j") return
  const { ensureGraphUser } = await import("@/lib/graph/ensure-user")
  await ensureGraphUser(userId)
  const { mirrorGraphProfile } = await import("./neo4j")
  await mirrorGraphProfile(userId, fields)
}

/**
 * Whether the display name, bio, share style, root audiences and wishlist link
 * and token are read from the owner's graph record (`sharing_read_owner_settings`).
 * Always in neo4j mode, where the `User` node is their only record; in supabase
 * mode only behind `SOCIAL_SHARING_EDITS_ENABLED`, as before.
 */
export function ownerSharingReadsFromRecord(): boolean {
  return getDataBackend() === "neo4j" || process.env.SOCIAL_SHARING_EDITS_ENABLED === "true"
}

/**
 * neo4j mode only: apply a `PUT /api/settings` save of the name, avatar copy,
 * wishlist link or token regeneration to the user's `User` node, deciding the
 * token from the node. Creates the node first if the account has none yet.
 */
export async function saveProfileSettingsToGraph(
  userId: string,
  change: import("./neo4j").GraphProfileSettingsChange,
  newToken: () => string
): Promise<import("./neo4j").GraphProfileSettingsResult> {
  if (getDataBackend() !== "neo4j") throw new Error("account: saveProfileSettingsToGraph is for neo4j mode only")
  const { ensureGraphUser } = await import("@/lib/graph/ensure-user")
  await ensureGraphUser(userId)
  const { saveGraphProfileSettings } = await import("./neo4j")
  return saveGraphProfileSettings(userId, change, newToken)
}
