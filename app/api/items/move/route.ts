import { NextResponse } from "next/server"
import { z } from "zod"
import { isPrivacyConflictError, PRIVACY_CONFLICT_CODE, PRIVACY_CONFLICT_MESSAGE } from "@/lib/api/privacy-conflict"
import { INVALID_BOX_ID } from "@/lib/data/boxes/types"
import { INVALID_ITEM_ID, ITEMS_NOT_OWNED } from "@/lib/data/item-move/types"
import { parseBody } from "@/lib/http/body"
import { HttpError } from "@/lib/http/errors"
import { withMutableUser } from "@/lib/http/route"
import { moveItemsForUser } from "@/lib/services/items/move-items"

const itemId = z.string({ error: INVALID_ITEM_ID })
const bodySchema = z
  .object({
    itemId: itemId.optional(),
    itemIds: z.array(itemId, { error: INVALID_ITEM_ID }).optional(),
    targetBoxId: z.string({ error: INVALID_BOX_ID }).nullable().optional(),
  })
  .refine((body) => (body.itemIds ? body.itemIds.length > 0 : Boolean(body.itemId)), {
    error: "itemId or itemIds array is required",
  })

/** Domain errors this route expects. The data layer raises them as plain `Error` messages. */
function mapError(error: unknown): HttpError | undefined {
  if (isPrivacyConflictError(error))
    return new HttpError(409, PRIVACY_CONFLICT_MESSAGE, { code: PRIVACY_CONFLICT_CODE })
  if (!(error instanceof Error)) return undefined
  if (error.message === INVALID_ITEM_ID || error.message === INVALID_BOX_ID) return new HttpError(400, error.message)
  // Both backends raise this for an item the user does not own; it has always answered 500 with this text.
  if (error.message === ITEMS_NOT_OWNED) return new HttpError(500, ITEMS_NOT_OWNED)
  return undefined
}

/**
 * Move one or more items to a target box.
 * Body: { itemId: string, targetBoxId: string | null } or { itemIds: string[], targetBoxId: string | null }.
 */
export const POST = withMutableUser(
  async ({ request, supabase, user }) => {
    const body = await parseBody(request, bodySchema)
    const { movedCount } = await moveItemsForUser(supabase, user.id, body)
    return NextResponse.json({ success: true, movedCount })
  },
  {
    area: "items",
    route: "/api/items/move",
    fallback: "Failed to move item",
    span: { name: "items.move", operation: "move" },
    mapError,
  }
)
