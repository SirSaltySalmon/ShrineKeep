import { readRows } from "@/lib/graph/tx"
import { ok, type GraphRpcHandler } from "./shared"
import { contextCypher, nickname, notFound, requireArgs, trimmedOrNull, uuidArg } from "./sharing_visibility"

/**
 * Neo4j port of `public.sharing_read_context(p_owner_id, p_viewer_id)` (final
 * definition: `20260909010000_public_profile_avatar_url.sql`).
 *
 * `not_found` when the owner is not publishable (missing, sandbox, or
 * `public_access_disabled_at` set) or either side blocks the other. Otherwise
 * the revision, the viewer category and the public profile.
 *
 * Where each field comes from:
 * - graph (`User` node, one statement): publishable and block checks,
 *   `viewerCategory`, `relationship` (`FRIENDS_WITH` / `REQUESTED`),
 *   `revision` (`sharing_revision`), `nickname` (`name`), `bio`,
 *   `avatarUrl` (`avatar_url`), and the `profile_share_style` flag;
 * - Supabase (`user_settings`, through the service client, only when
 *   `profile_share_style` is on): `sharedStyle.colorScheme`,
 *   `headerFontFamily`, `bodyFontFamily`, `borderRadius`. Theme settings stay
 *   on Supabase in both modes.
 */

const STATEMENT = `${contextCypher("OPTIONAL MATCH (owner:User {id: $ownerId})")}
RETURN ok, category,
  toString(owner.sharing_revision) AS revision,
  owner.name AS name, owner.avatar_url AS avatarUrl, owner.bio AS bio,
  coalesce(owner.profile_share_style, false) AS shareStyle,
  CASE
    WHEN category = 'guest' THEN 'none'
    WHEN category = 'owner' THEN 'self'
    WHEN category = 'friend' THEN 'friends'
    WHEN viewer IS NOT NULL AND EXISTS { MATCH (viewer)-[:REQUESTED]->(owner) } THEN 'outgoing_pending'
    WHEN viewer IS NOT NULL AND EXISTS { MATCH (owner)-[:REQUESTED]->(viewer) } THEN 'incoming_pending'
    ELSE 'none'
  END AS relationship`

async function readSharedStyle(ownerId: string): Promise<Record<string, unknown> | null> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  const { data, error } = await createSupabaseServiceClient()
    .from("user_settings")
    .select("color_scheme, header_font_family, body_font_family, border_radius")
    .eq("user_id", ownerId)
    .maybeSingle()
  if (error) throw new Error(`sharing_read_context: could not read the shared style: ${error.message}`)
  if (!data) return null
  return {
    colorScheme: data.color_scheme ?? {},
    headerFontFamily: data.header_font_family ?? null,
    bodyFontFamily: data.body_font_family ?? null,
    borderRadius: data.border_radius ?? null,
  }
}

const handler: GraphRpcHandler = async (args) => {
  requireArgs("sharing_read_context", args, ["p_owner_id", "p_viewer_id"])
  const ownerId = uuidArg(args.p_owner_id)
  const viewerId = uuidArg(args.p_viewer_id)
  if (ownerId === null) return notFound()

  const [row] = await readRows(STATEMENT, { ownerId, viewerId })
  if (!row || row.ok !== true) return notFound()

  const sharedStyle = row.shareStyle === true ? await readSharedStyle(ownerId) : null
  return ok({
    revision: (row.revision as string | null) ?? null,
    viewerCategory: row.category,
    profile: {
      id: ownerId,
      nickname: nickname(row.name, ownerId),
      bio: typeof row.bio === "string" ? row.bio : "",
      avatar: null,
      avatarUrl: trimmedOrNull(row.avatarUrl),
      sharedStyle,
      relationship: row.relationship,
    },
  })
}

export default handler
