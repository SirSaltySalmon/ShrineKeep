import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { flattenBoxCopyTreesForAtomicPaste } from "@/lib/api/copy-expand"
import { itemCapResponse } from "@/lib/api/item-cap-error"
import { buildDemoBoxCopyPayloads } from "@/lib/demo/build-demo-paste-trees"
import { ensureDemoTagIds } from "@/lib/demo/ensure-demo-tags"
import { setDashboardDemoPromptDismissed } from "@/lib/demo/set-demo-prompt-dismissed"
import { getEffectiveCap, getSubscriptionStatus } from "@/lib/subscription"
import { getDataBackend } from "@/lib/data/backend"
import { getBackendRpc } from "@/lib/data/rpc"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { rpcErrorAsThrowable } from "@/lib/data/copy/pg-errors"

export async function POST(_request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session
    if (getDataBackend() === "neo4j") await ensureGraphUser(user.id)

    const tagIdsByName = await ensureDemoTagIds(supabase, user.id)
    const trees = buildDemoBoxCopyPayloads(tagIdsByName)
    const { nodes, items, wishlistItems } = flattenBoxCopyTreesForAtomicPaste(trees)

    // The function ignores p_cap and reads item_cap_for_user itself (the graph handler too),
    // so neo4j mode skips these two reads.
    let rpcCap: number | null = null
    if (getDataBackend() !== "neo4j") {
      const { isPro } = await getSubscriptionStatus(supabase, user.id)
      const cap = await getEffectiveCap(supabase, user.id, isPro)
      rpcCap = Number.isFinite(cap) ? cap : null
    }

    const { data, error } = await getBackendRpc(supabase)("paste_box_trees_atomic", {
      p_user_id: user.id,
      p_target_parent_box_id: null,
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

    await setDashboardDemoPromptDismissed(supabase, user.id)

    const createdBoxIds = Array.isArray((data as { created_box_ids?: string[] } | null)?.created_box_ids)
      ? (data as { created_box_ids: string[] }).created_box_ids
      : []

    return NextResponse.json({ success: true, createdBoxIds })
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to seed demo data"
    console.error("demo seed:", error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
