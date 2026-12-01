import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import type { BoxCopyPayload } from "@/lib/types"
import { itemCapResponse } from "@/lib/api/item-cap-error"
import {
  expandBoxRefsToTrees,
  flattenBoxCopyTreesForAtomicPaste,
} from "@/lib/api/copy-expand"
import { getEffectiveCap, getSubscriptionStatus } from "@/lib/subscription"
import { getOwnedBoxIdSet } from "@/lib/api/validate-box-ownership"
import {
  ensurePasteTreesPresent,
  parsePasteBoxesRequest,
  type PasteBoxesRequestBody,
} from "@/lib/services/boxes/paste-boxes"
import { getDataBackend } from "@/lib/data/backend"
import { getBackendRpc } from "@/lib/data/rpc"
import { INVALID_BOX_ID, isUuid } from "@/lib/data/boxes/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { rpcErrorAsThrowable } from "@/lib/data/copy/pg-errors"

/**
 * Paste one or more box trees under targetParentBoxId. Body: { trees: BoxCopyPayload[], targetParentBoxId: string | null }.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const body = (await request.json()) as PasteBoxesRequestBody
    const { inputTrees, sourceRootBoxIds, targetParentBoxId } =
      parsePasteBoxesRequest(body)

    if (getDataBackend() === "neo4j") {
      // Ids reach Cypher only as validated UUIDs; Postgres rejects the rest when it casts them.
      if (targetParentBoxId !== null && !isUuid(targetParentBoxId)) {
        return NextResponse.json(
          { error: "targetParentBoxId must reference one of your boxes" },
          { status: 400 }
        )
      }
      if (!Array.isArray(sourceRootBoxIds) || !sourceRootBoxIds.every(isUuid)) {
        return NextResponse.json({ error: INVALID_BOX_ID }, { status: 400 })
      }
      await ensureGraphUser(user.id)
    }

    if (targetParentBoxId) {
      const ownedParents = await getOwnedBoxIdSet(supabase, user.id, [
        targetParentBoxId,
      ])
      if (!ownedParents.has(targetParentBoxId)) {
        return NextResponse.json(
          { error: "targetParentBoxId must reference one of your boxes" },
          { status: 400 }
        )
      }
    }

    let trees: BoxCopyPayload[] = inputTrees
    if (sourceRootBoxIds.length > 0) {
      trees = await expandBoxRefsToTrees(supabase, user.id, sourceRootBoxIds)
    }

    ensurePasteTreesPresent(trees, sourceRootBoxIds)

    const { nodes, items, wishlistItems } = flattenBoxCopyTreesForAtomicPaste(trees)
    // The function ignores p_cap and reads item_cap_for_user itself (the graph handler too),
    // so neo4j mode skips these two reads.
    let rpcCap: number | null = null
    if (getDataBackend() !== "neo4j") {
      const { isPro } = await getSubscriptionStatus(supabase, user.id)
      const cap = await getEffectiveCap(
        supabase,
        user.id,
        isPro
      )
      rpcCap = Number.isFinite(cap) ? cap : null
    }

    const { data, error } = await getBackendRpc(supabase)("paste_box_trees_atomic", {
      p_user_id: user.id,
      p_target_parent_box_id: targetParentBoxId,
      p_cap: rpcCap,
      p_nodes: nodes,
      p_items: items,
      p_wishlist_items: wishlistItems,
    })

    if (error) {
      const capResponse = itemCapResponse(error)
      if (capResponse) return capResponse
      throw rpcErrorAsThrowable(error)
    }

    const createdBoxIds = Array.isArray((data as { created_box_ids?: string[] } | null)?.created_box_ids)
      ? (data as { created_box_ids: string[] }).created_box_ids
      : []

    return NextResponse.json({ success: true, createdBoxIds })
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === "trees array or sourceRootBoxIds array is required"
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    const message =
      error instanceof Error ? error.message : "Failed to paste box tree"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
