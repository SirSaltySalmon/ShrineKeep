import type { createSupabaseServerClient } from "@/lib/supabase/server"
import {
  SOURCE_BOXES_MISSING,
  SOURCE_ITEMS_MISSING,
  type CopySource,
  type LoadedItems,
  type LoadedTrees,
  type SourceBoxRow,
  type SourceItemRow,
  type SourceTreeItemRow,
  type SourceValueRow,
  type SourceWishlistItemRow,
} from "./types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/** The queries `lib/api/copy-expand.ts` ran before the experiment, unchanged and in the same order. */

async function fetchSubtreeBoxIds(supabase: Supabase, userId: string, rootIds: string[]): Promise<string[]> {
  const allBoxIds = new Set<string>(rootIds)
  let currentLevel = [...rootIds]

  while (currentLevel.length > 0) {
    const { data: children, error } = await supabase
      .from("boxes")
      .select("id")
      .in("parent_box_id", currentLevel)
      .eq("user_id", userId)
    if (error) throw error
    if (!children?.length) break
    currentLevel = children.map((c) => c.id)
    currentLevel.forEach((id) => allBoxIds.add(id))
  }

  return Array.from(allBoxIds)
}

async function loadItems(supabase: Supabase, userId: string, dedupedIds: string[]): Promise<LoadedItems> {
  const { data: sourceItems, error: itemsError } = await supabase
    .from("items")
    .select(
      `
      id,
      user_id,
      name,
      description,
      current_value,
      acquisition_date,
      acquisition_price,
      expected_price,
      thumbnail_url,
      is_wishlist,
      wishlist_target_box_id,
      photos (url, storage_path, asset_id, is_thumbnail),
      item_tags (
        tag:tags (id)
      )
    `
    )
    .in("id", dedupedIds)
    .eq("user_id", userId)

  if (itemsError) throw itemsError

  const rows = (sourceItems ?? []) as SourceItemRow[]
  if (rows.length !== dedupedIds.length) {
    throw new Error(SOURCE_ITEMS_MISSING)
  }

  const { data: valueHistory, error: historyError } = await supabase
    .from("value_history")
    .select("item_id, value, recorded_at")
    .in("item_id", dedupedIds)
    .order("recorded_at", { ascending: true })

  if (historyError) throw historyError

  return { rows, history: (valueHistory ?? []) as SourceValueRow[] }
}

async function loadTrees(supabase: Supabase, userId: string, rootIds: string[]): Promise<LoadedTrees> {
  const subtreeIds = await fetchSubtreeBoxIds(supabase, userId, rootIds)
  if (subtreeIds.length === 0) return { boxes: [], items: [], wishlistItems: [], history: [] }

  const { data: boxes, error: boxesError } = await supabase
    .from("boxes")
    .select("id, parent_box_id, name, description, position")
    .in("id", subtreeIds)
    .eq("user_id", userId)
  if (boxesError) throw boxesError

  const boxRows = (boxes ?? []) as SourceBoxRow[]
  const boxIds = new Set(boxRows.map((box) => box.id))
  if (rootIds.some((id) => !boxIds.has(id))) {
    throw new Error(SOURCE_BOXES_MISSING)
  }

  const { data: items, error: itemsError } = await supabase
    .from("items")
    .select(
      `
      id,
      box_id,
      user_id,
      name,
      description,
      current_value,
      acquisition_date,
      acquisition_price,
      expected_price,
      thumbnail_url,
      is_wishlist,
      wishlist_target_box_id,
      position,
      photos (url, storage_path, asset_id, is_thumbnail),
      item_tags (
        tag:tags (id)
      )
    `
    )
    .in("box_id", subtreeIds)
    .eq("user_id", userId)
    .eq("is_wishlist", false)
  if (itemsError) throw itemsError

  const { data: wishlistItems, error: wishlistItemsError } = await supabase
    .from("items")
    .select(
      `
      id,
      wishlist_target_box_id,
      user_id,
      name,
      description,
      current_value,
      acquisition_date,
      acquisition_price,
      expected_price,
      thumbnail_url,
      is_wishlist,
      position,
      photos (url, storage_path, asset_id, is_thumbnail),
      item_tags (
        tag:tags (id)
      )
    `
    )
    .in("wishlist_target_box_id", subtreeIds)
    .eq("user_id", userId)
    .eq("is_wishlist", true)
  if (wishlistItemsError) throw wishlistItemsError

  const itemRows = (items ?? []) as SourceTreeItemRow[]
  const wishlistRows = (wishlistItems ?? []) as SourceWishlistItemRow[]
  const itemIds = [...itemRows, ...wishlistRows].map((item) => item.id)
  let history: SourceValueRow[] = []
  if (itemIds.length > 0) {
    const { data: valueHistory, error: historyError } = await supabase
      .from("value_history")
      .select("item_id, value, recorded_at")
      .in("item_id", itemIds)
      .order("recorded_at", { ascending: true })
    if (historyError) throw historyError
    history = (valueHistory ?? []) as SourceValueRow[]
  }

  return { boxes: boxRows, items: itemRows, wishlistItems: wishlistRows, history }
}

async function countCollectionItems(supabase: Supabase, userId: string, rootIds: string[]): Promise<number> {
  const subtreeIds = await fetchSubtreeBoxIds(supabase, userId, rootIds)
  if (subtreeIds.length === 0) return 0

  const { count, error } = await supabase
    .from("items")
    .select("*", { count: "exact", head: true })
    .in("box_id", subtreeIds)
    .eq("user_id", userId)
    .eq("is_wishlist", false)
  if (error) throw error
  return count ?? 0
}

export function supabaseCopySource(supabase: Supabase): CopySource {
  return {
    loadItems: (userId, ids) => loadItems(supabase, userId, ids),
    loadTrees: (userId, rootIds) => loadTrees(supabase, userId, rootIds),
    countCollectionItems: (userId, rootIds) => countCollectionItems(supabase, userId, rootIds),
  }
}
