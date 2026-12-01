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
