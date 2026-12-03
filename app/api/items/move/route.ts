import { NextResponse } from "next/server"
import { z } from "zod"
import { isPrivacyConflictError, PRIVACY_CONFLICT_CODE, PRIVACY_CONFLICT_MESSAGE } from "@/lib/api/privacy-conflict"
import { INVALID_BOX_ID } from "@/lib/data/boxes/types"
import { INVALID_ITEM_ID, ITEMS_NOT_OWNED } from "@/lib/data/item-move/types"
import { parseBody } from "@/lib/http/body"
import { HttpError } from "@/lib/http/errors"
import { withMutableUser } from "@/lib/http/route"
import { isUuid } from "@/lib/ids"
import { moveItemsForUser } from "@/lib/services/items/move-items"

/** Raised by both backends (Postgres check 23514, graph `InvalidCollectionTargetError`) for a target box the user cannot use. */
const INVALID_COLLECTION_TARGET = "invalid collection target"

// Ids are checked here so both backends answer a malformed id with 400 before any query.
const itemId = z.string({ error: INVALID_ITEM_ID }).refine(isUuid, { error: INVALID_ITEM_ID })
const bodySchema = z
  .object({
    // An empty `itemId` counts as absent, as it always has ("itemId or itemIds array is required").
    itemId: z.union([z.literal(""), itemId], { error: INVALID_ITEM_ID }).nullish(),
    itemIds: z.array(itemId, { error: INVALID_ITEM_ID }).nullish(),
    targetBoxId: z.string({ error: INVALID_BOX_ID }).refine(isUuid, { error: INVALID_BOX_ID }).nullish(),
  })
  .transform((body) => ({ itemIds: body.itemIds ?? (body.itemId ? [body.itemId] : []), targetBoxId: body.targetBoxId }))
  .refine((body) => body.itemIds.length > 0, { error: "itemId or itemIds array is required" })

/** Domain errors this route expects. The data layer raises them as plain `Error` messages. */
function mapError(error: unknown): HttpError | undefined {
  if (isPrivacyConflictError(error))
    return new HttpError(409, PRIVACY_CONFLICT_MESSAGE, { code: PRIVACY_CONFLICT_CODE })
  if (!(error instanceof Error)) return undefined
  if (error.message === INVALID_ITEM_ID || error.message === INVALID_BOX_ID) return new HttpError(400, error.message)
  // These two have always answered 500 with their own text; kept until the data layer types them.
  if (error.message === ITEMS_NOT_OWNED || error.message === INVALID_COLLECTION_TARGET)
    return new HttpError(500, error.message)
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
