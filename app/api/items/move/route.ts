import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { startRouteSpan } from "@/lib/monitoring/sentry"
import { moveItemsForUser, type MoveItemsRequestBody } from "@/lib/services/items/move-items"
import { isPrivacyConflictError, PRIVACY_CONFLICT_CODE, PRIVACY_CONFLICT_MESSAGE } from "@/lib/api/privacy-conflict"
import { INVALID_BOX_ID } from "@/lib/data/boxes/types"
import { INVALID_ITEM_ID } from "@/lib/data/item-move/types"

/**
 * Move one or more items to a target box.
 * Body: { itemId: string, targetBoxId: string | null } or { itemIds: string[], targetBoxId: string | null }.
 * Uses optimized batch movement for multiple items.
 */
export async function POST(request: NextRequest) {
  return startRouteSpan(
    "items.move",
    "http.server",
    { "feature.area": "items", "feature.operation": "move" },
    async () => {
      try {
        const session = await requireMutableUser()
        if (!session.ok) return session.response
        const { supabase, user } = session

        const body = (await request.json()) as MoveItemsRequestBody
        const { movedCount } = await moveItemsForUser(supabase, user.id, body)
        return NextResponse.json({ success: true, movedCount })
      } catch (error: unknown) {
        if (isPrivacyConflictError(error)) {
          return NextResponse.json(
            { error: PRIVACY_CONFLICT_MESSAGE, code: PRIVACY_CONFLICT_CODE },
            { status: 409 }
          )
        }
        if (
          error instanceof Error &&
          (error.message === "itemId or itemIds array is required" ||
            error.message === INVALID_ITEM_ID ||
            error.message === INVALID_BOX_ID)
        ) {
          return NextResponse.json({ error: error.message }, { status: 400 })
        }
        const message =
          error instanceof Error ? error.message : "Failed to move item"
        return NextResponse.json({ error: message }, { status: 500 })
      }
    }
  )
}
