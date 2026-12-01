import { readRows, writeRows } from "./tx"

/**
 * Make sure the acting user has a `User` node. Postgres creates the profile
 * row from an auth trigger at signup; the graph has no such hook, so the node
 * is created on first use from the Supabase profile (identity stays in
 * Supabase, the node carries what graph queries need).
 *
 * Call once at the top of every neo4j-mode request, before any transaction.
 * Costs one indexed lookup the first time a process sees a user, then nothing.
 */
const known = new Set<string>()

/**
 * The signed-in user has no profile row: the account was deleted after its
 * session token was issued. Read paths verify that token locally, so it can
 * arrive here still valid; callers answer it as "not signed in".
 */
export class GraphProfileMissingError extends Error {
  constructor() {
    super("ensureGraphUser: no profile row for this user")
    this.name = "GraphProfileMissingError"
  }
}

export async function ensureGraphUser(userId: string): Promise<void> {
  if (known.has(userId)) return
  const existing = await readRows("MATCH (u:User {id: $id}) RETURN u.id AS id", { id: userId })
  if (existing.length === 0) {
    const profile = await loadProfile(userId)
    await writeRows(
      `MERGE (u:User {id: $id})
       ON CREATE SET u = $props,
         u.sharing_revision = toInteger($sharing_revision),
         u.created_at = datetime($created_at),
         u.updated_at = datetime($updated_at),
         u.sandbox_expires_at = datetime($sandbox_expires_at),
         u.public_access_disabled_at = datetime($public_access_disabled_at)`,
      profile
    )
  }
  known.add(userId)
}

/** Forget one user, after their node was deleted. */
export function forgetEnsuredGraphUser(userId: string): void {
  known.delete(userId)
}

/** Forget cached lookups. For tests that delete users. */
export function resetEnsuredGraphUsers(): void {
  known.clear()
}

async function loadProfile(userId: string): Promise<Record<string, unknown>> {
  // Imported here so tests and scripts that never create a user do not need Supabase credentials.
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  const service = createSupabaseServiceClient()
  const [user, settings, profile] = await Promise.all([
    service
      .from("users")
      .select(
        "id, username, name, avatar_url, grandfathered_item_count, is_sandbox, sandbox_expires_at, public_access_disabled_at, sharing_revision, created_at, updated_at"
      )
      .eq("id", userId)
      .maybeSingle(),
    service
      .from("user_settings")
      .select(
        "root_collection_visibility, root_share_financials, root_wishlist_visibility, wishlist_link_enabled, wishlist_share_token, profile_share_style"
      )
      .eq("user_id", userId)
      .maybeSingle(),
    service.from("public_profiles").select("bio, avatar_asset_id").eq("user_id", userId).maybeSingle(),
  ])
  if (user.error) throw user.error
  // A failed read here must not become a node with default sharing settings that then sticks.
  if (settings.error) throw settings.error
  if (profile.error) throw profile.error
  if (!user.data) throw new GraphProfileMissingError()
  const props: Record<string, unknown> = {
    id: userId,
    username: user.data.username,
    name: user.data.name,
    is_sandbox: user.data.is_sandbox === true,
    root_collection_visibility: settings.data?.root_collection_visibility ?? "private",
    root_share_financials: settings.data?.root_share_financials ?? false,
    root_wishlist_visibility: settings.data?.root_wishlist_visibility ?? "private",
    wishlist_link_enabled: settings.data?.wishlist_link_enabled ?? false,
    profile_share_style: settings.data?.profile_share_style ?? false,
    bio: profile.data?.bio ?? "",
  }
  // Neo4j rejects null property values inside a map used with SET =, so add optional ones only when present.
  const optional: Record<string, unknown> = {
    avatar_url: user.data.avatar_url,
    grandfathered_item_count: user.data.grandfathered_item_count,
    wishlist_share_token: settings.data?.wishlist_share_token,
    avatar_asset_id: profile.data?.avatar_asset_id,
  }
  for (const key of Object.keys(optional)) {
    if (optional[key] !== null && optional[key] !== undefined) props[key] = optional[key]
  }
  return {
    id: userId,
    props,
    sharing_revision: String(user.data.sharing_revision ?? 0),
    created_at: user.data.created_at,
    updated_at: user.data.updated_at,
    sandbox_expires_at: user.data.sandbox_expires_at ?? null,
    public_access_disabled_at: user.data.public_access_disabled_at ?? null,
  }
}
