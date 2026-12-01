import type { GraphRpcHandler } from "./shared"
import { castUuid, notNullViolation } from "@/lib/data/copy/pg-errors"
import { parsePastePayload } from "@/lib/data/copy/paste-payload"
import { pasteGraphBoxTrees } from "@/lib/data/copy/paste-graph"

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
  const cap = plan.collectionItemCount > 0 ? await loadItemCap(userId) : null
  return pasteGraphBoxTrees(userId, targetParentBoxId, plan, cap)
}

export default handler
