import type { ItemPhotoInput } from "./types"

/**
 * The rows `createItems` derives from each input item, shared by both
 * backends so they create the same photos, value points and tag links.
 * Moved unchanged from `lib/api/create-item.ts`.
 */

/**
 * Build photo insert data for an item.
 * Returns array of photo insert objects.
 */
export function buildPhotosInsertData(
  itemId: string,
  photos: ItemPhotoInput[]
): Array<{
  item_id: string
  url: string
  storage_path: string | null
  asset_id: string | null
  is_thumbnail: boolean
}> {
  if (photos.length === 0) return []

  return photos.map((p) => ({
    item_id: itemId,
    url: p.url,
    storage_path: p.storage_path ?? null,
    asset_id: p.asset_id ?? null,
    is_thumbnail: p.is_thumbnail,
  }))
}

/**
 * Build value_history insert data for an item.
 * Returns array of value_history insert objects.
 */
export function buildValueHistoryInsertData(
  itemId: string,
  valueHistory: { value: number; recorded_at: string }[] | undefined,
  currentValue: number | null | undefined
): Array<{
  item_id: string
  value: number
  recorded_at?: string
}> {
  if (valueHistory && valueHistory.length > 0) {
    // Copy value_history records (for copied items)
    return valueHistory.map((vh) => ({
      item_id: itemId,
      value: vh.value,
      recorded_at: vh.recorded_at,
    }))
  } else if (currentValue != null && valueHistory === undefined) {
    // Create single record for new item (only if valueHistory was not provided at all)
    // If valueHistory is empty array [], don't create - item was copied but has no history
    return [
      {
        item_id: itemId,
        value: currentValue,
      },
    ]
  }
  return []
}

/**
 * Build item_tags insert data for an item.
 * Returns array of item_tags insert objects.
 */
export function buildItemTagsInsertData(
  itemId: string,
  tagIds: string[],
  validTagIds: Set<string>
): Array<{
  item_id: string
  tag_id: string
}> {
  if (tagIds.length === 0 || validTagIds.size === 0) return []

  return Array.from(validTagIds)
    .filter((tagId) => tagIds.includes(tagId))
    .map((tag_id) => ({ item_id: itemId, tag_id }))
}
