import { isUuid } from "@/lib/data/boxes/types"
import type { PhotoStorageRow } from "@/lib/api/photo-storage"

/** Shown in place of a request item id that is not a UUID (neo4j mode validates ids up front). */
export const INVALID_ITEM_ID = "Invalid item id"

/** The error both backends raise when a batch names an item the user does not own (or names one twice). */
export const ITEMS_NOT_OWNED = "Some items not found or do not belong to user"

/** What deleting items removed: the photo rows that were attached, for the storage clean-up that follows. */
export interface DeletedItems {
  deletedCount: number
  photos: PhotoStorageRow[]
}

/** Throws `INVALID_ITEM_ID` unless every id is a UUID. Neo4j has no uuid column type to reject a malformed id. */
export function assertItemIds(itemIds: unknown): asserts itemIds is string[] {
  // The request body is only cast, so `itemIds` may be any JSON value with a length.
  if (!Array.isArray(itemIds) || !itemIds.every((id) => isUuid(id))) throw new Error(INVALID_ITEM_ID)
}
