import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { validateTags } from "@/lib/api/validation"
import { itemCapErrorFromDb } from "@/lib/api/item-cap-error"
import { buildItemTagsInsertData, buildPhotosInsertData, buildValueHistoryInsertData } from "./build"
import type { CreateItemInput, ExistingItemMatchRow, ItemPhotoInput } from "./types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * The Supabase queries behind item creation, moved here unchanged from
 * `lib/api/create-item.ts` and the wishlist import / staged suggestion routes.
 * They run as the signed-in user, so RLS and the item triggers apply.
 */

/**
 * Collect and validate all unique tag IDs from items.
 */
async function collectAndValidateTags(
  supabase: Supabase,
  userId: string,
  items: Array<{ tagIds?: string[] }>
): Promise<Set<string>> {
  const allTagIds = new Set<string>()
  for (const item of items) {
    if (item.tagIds) {
      item.tagIds.forEach((id) => allTagIds.add(id))
    }
  }
  return await validateTags(supabase, userId, Array.from(allTagIds))
}

/**
 * Build related data (photos, value_history, tags) for a batch of items.
 */
interface RelatedData {
  photos: Array<{
    item_id: string
    url: string
    storage_path: string | null
    asset_id: string | null
    is_thumbnail: boolean
  }>
  valueHistory: Array<{
    item_id: string
    value: number
    recorded_at?: string
  }>
  tags: Array<{ item_id: string; tag_id: string }>
}

interface ItemWithId {
  itemId: string
  photos?: ItemPhotoInput[]
  tagIds?: string[]
  valueHistory?: { value: number; recorded_at: string }[]
  currentValue?: number | null
}

function buildRelatedData(items: ItemWithId[], validTagIds: Set<string>): RelatedData {
  const result: RelatedData = {
    photos: [],
    valueHistory: [],
    tags: [],
  }

  for (const item of items) {
    result.photos.push(...buildPhotosInsertData(item.itemId, item.photos ?? []))
    result.valueHistory.push(
      ...buildValueHistoryInsertData(item.itemId, item.valueHistory, item.currentValue)
    )
    result.tags.push(...buildItemTagsInsertData(item.itemId, item.tagIds ?? [], validTagIds))
  }

  return result
}

/**
 * Insert related data (photos, value_history, tags).
 */
async function insertRelatedData(
  supabase: Supabase,
  data: RelatedData,
  operations: string[]
): Promise<void> {
  if (data.photos.length > 0) {
    const { error: photosError } = await supabase.from("photos").insert(data.photos)
    if (photosError) throw photosError
    operations.push(`inserted ${data.photos.length} photo(s)`)
  }

  if (data.valueHistory.length > 0) {
    const { error: historyError } = await supabase.from("value_history").insert(data.valueHistory)
    if (historyError) throw historyError
    operations.push(`inserted ${data.valueHistory.length} value_history record(s)`)
  }

  if (data.tags.length > 0) {
    const { error: tagsError } = await supabase.from("item_tags").insert(data.tags)
    if (tagsError) throw tagsError
    operations.push(`inserted ${data.tags.length} item_tag association(s)`)
  }
}

/**
 * Process creates: insert items and their related data.
 */
export async function createSupabaseItems(
  supabase: Supabase,
  userId: string,
  creates: CreateItemInput[],
  operations: string[]
): Promise<string[]> {
  // Validate tags
  const validTagIds = await collectAndValidateTags(supabase, userId, creates)
  if (validTagIds.size > 0) {
    operations.push(`validated ${validTagIds.size} unique tag(s)`)
  }

  // Insert items
  const itemDataArray = creates.map((item) => item.itemData)
  const { data: newItems, error: itemsError } = await supabase
    .from("items")
    .insert(itemDataArray)
    .select("id")

  if (itemsError) throw itemCapErrorFromDb(itemsError) ?? itemsError
  if (!newItems || newItems.length !== creates.length) {
    throw new Error(`Failed to create all items: expected ${creates.length}, got ${newItems?.length ?? 0}`)
  }

  const createdIds = newItems.map((item) => item.id)
  operations.push(`created ${createdIds.length} item(s)`)

  // Build related data
  const itemsWithIds: ItemWithId[] = creates.map((item, i) => ({
    itemId: createdIds[i]!,
    photos: item.photos,
    tagIds: item.tagIds,
    valueHistory: item.valueHistory,
    currentValue: item.currentValue,
  }))

  const relatedData = buildRelatedData(itemsWithIds, validTagIds)
  await insertRelatedData(supabase, relatedData, operations)

  return createdIds
}

/** `app/api/wishlist/import` preview: every item's name and kind. */
export async function listSupabaseImportMatches(
  supabase: Supabase,
  userId: string
): Promise<ExistingItemMatchRow[]> {
  const { data, error } = await supabase
    .from("items")
    .select("name, is_wishlist")
    .eq("user_id", userId)
  if (error) throw error
  return (data ?? []) as ExistingItemMatchRow[]
}

/** `app/api/items/suggestions/create` preview: every item's name, kind and container. */
export async function listSupabaseSuggestionMatches(
  supabase: Supabase,
  userId: string
): Promise<ExistingItemMatchRow[]> {
  const { data, error } = await supabase
    .from("items")
    .select("name, is_wishlist, box_id, wishlist_target_box_id")
    .eq("user_id", userId)
  if (error) throw error
  return (data ?? []) as ExistingItemMatchRow[]
}

/** `app/api/items/suggestions/create` rollback: remove the box created for a failed apply. */
export async function deleteSupabaseCreatedBox(
  supabase: Supabase,
  userId: string,
  boxId: string
): Promise<void> {
  await supabase.from("boxes").delete().eq("id", boxId).eq("user_id", userId)
}
