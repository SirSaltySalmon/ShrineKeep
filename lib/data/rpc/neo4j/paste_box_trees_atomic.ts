import type { SupabaseClient } from "@supabase/supabase-js"
import type { GraphRpcHandler } from "./shared"
import { castUuid, notNullViolation } from "@/lib/data/copy/pg-errors"
import { parsePastePayload, type PastePlan } from "@/lib/data/copy/paste-payload"
import { pasteGraphBoxTrees } from "@/lib/data/copy/paste-graph"
import { mediaServiceClient } from "./media_shared"

/**
 * The cap from `public.item_cap_for_user`, which reads subscriptions: those
 * stay in Postgres, so the cap comes from there and the count from the graph.
 * Null means uncapped. `p_cap` is ignored, as the SQL function ignores it.
 */
async function loadItemCap(userId: string): Promise<number | null> {
  // Imported here so a paste without collection items needs no Supabase credentials.
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  const { data, error } = await createSupabaseServiceClient().rpc("item_cap_for_user", { p_user_id: userId })
  if (error) throw error
  return data === null || data === undefined ? null : Number(data)
}

/** Object paths per registry lookup: keeps the PostgREST query string short. */
const PATH_CHUNK = 100

/**
 * Give each pasted photo the `asset_id` of the user's own ready item-photo
 * asset registered at its `storage_path`, or none. The payload's `asset_id`
 * is never read (`parsePastePayload` drops it): a client could name another
 * user's asset and have it signed. Without an id the photo would be invisible
 * to the GC gate's id check and unsigned, so resolve it here, on the server,
 * by owner, bucket, state and path. Postgres needs no counterpart: its
 * `photos` rows keep `asset_id` null on paste, so this is a deliberate
 * difference from the SQL function.
 */
export async function resolvePasteAssets(
  userId: string,
  plan: PastePlan,
  service: () => Promise<SupabaseClient> = mediaServiceClient
): Promise<void> {
  const prefix = `${userId}/`
  const paths: string[] = []
  const seen: Record<string, true> = {}
  plan.items.forEach((item) =>
    item.photos.forEach((photo) => {
      const path = photo.storage_path
      if (typeof path === "string" && path.startsWith(prefix) && path.indexOf("..") < 0 && !seen[path]) {
        seen[path] = true
        paths.push(path)
      }
    })
  )
  if (paths.length === 0) return
  const client = await service()
  const assetByPath: Record<string, string> = {}
  for (let start = 0; start < paths.length; start += PATH_CHUNK) {
    const { data, error } = await client
      .from("media_assets")
      .select("id, object_path")
      .eq("owner_id", userId)
      .eq("bucket", "item-photos")
      .eq("state", "ready")
      .in("object_path", paths.slice(start, start + PATH_CHUNK))
    if (error) throw error
    ;((data as { id: string; object_path: string }[] | null) ?? []).forEach((row) => {
      assetByPath[row.object_path] = row.id.toLowerCase()
    })
  }
  plan.items.forEach((item) =>
    item.photos.forEach((photo) => {
      const assetId = photo.storage_path !== undefined ? assetByPath[photo.storage_path] : undefined
      if (assetId) photo.asset_id = assetId
      else delete photo.asset_id
    })
  )
}

function uuidArgument(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return castUuid(String(value))
}

/**
 * Neo4j port of `paste_box_trees_atomic(p_user_id, p_target_parent_box_id,
 * p_cap, p_nodes, p_items, p_wishlist_items)`, final definition in
 * supabase/migrations/20261119100100_item_cap_definition_and_lock_order.sql.
 * Returns `{ created_box_ids, created_items }` with the roots in position
 * order; raises the SQL's payload messages, `invalid parent`, `publication
 * unavailable` and `item_limit_reached:<count>:<cap>` with the same codes.
 *
 * The caller passes the session user as `p_user_id` (the SQL function runs as
 * that user, so RLS rejects any other id) and has run `ensureGraphUser`.
 */
const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts the uuid arguments before the function body runs.
  const userId = uuidArgument(args.p_user_id)
  const targetParentBoxId = uuidArgument(args.p_target_parent_box_id)
  if (userId === null) throw notNullViolation("user_id", "boxes")
  const plan = parsePastePayload(args)
  const [cap] = await Promise.all([
    plan.collectionItemCount > 0 ? loadItemCap(userId) : Promise.resolve(null),
    resolvePasteAssets(userId, plan),
  ])
  return pasteGraphBoxTrees(userId, targetParentBoxId, plan, cap)
}

export default handler
