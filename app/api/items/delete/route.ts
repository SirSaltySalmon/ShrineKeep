import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { deleteItemsForUser, type DeleteItemsRequestBody } from "@/lib/services/items/delete-items"
import { INVALID_ITEM_ID } from "@/lib/data/item-move/types"

/**
 * Delete one or more items. Only deletes a photo file from storage when
 * no other item's photo references that path (shared refs after copy/paste).
 * Body: { itemId: string } or { itemIds: string[] } for bulk.
 * Uses optimized batch deletion for multiple items.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const body = (await request.json()) as DeleteItemsRequestBody
    const { deletedPhotos, deletedCount } = await deleteItemsForUser(supabase, user.id, body)
    return NextResponse.json({
      success: true,
      deletedPhotos,
      deletedCount,
    })
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.message === "itemId or itemIds array is required" || error.message === INVALID_ITEM_ID)
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "object" && error !== null && "message" in error
          ? String((error as { message: unknown }).message)
          : "Failed to delete item"

    console.error("Error deleting item:", message, error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
