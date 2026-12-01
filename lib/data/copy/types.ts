/**
 * Rows the copy/paste expansion in `lib/api/copy-expand.ts` reads, in the
 * shapes PostgREST returns them. Each backend loads them (`supabase.ts`,
 * `neo4j.ts`); the expansion itself is shared, so both backends build the same
 * paste payloads from the same rows.
 */

export interface SourcePhotoRow {
  url: string
  storage_path?: string | null
  asset_id?: string | null
  is_thumbnail: boolean
}

export interface SourceItemRow {
  id: string
  user_id: string
  name: string
  description: string | null
  current_value: number | null
  acquisition_date: string | null
  acquisition_price: number | null
  expected_price: number | null
  thumbnail_url: string | null
  is_wishlist: boolean
  wishlist_target_box_id: string | null
  photos?: SourcePhotoRow[]
  item_tags?: Array<{ tag?: { id?: string } }>
}

export interface SourceBoxRow {
  id: string
  parent_box_id: string | null
  name: string
  description: string | null
  position: number
}

export interface SourceTreeItemRow extends SourceItemRow {
  box_id: string | null
  position: number
}

/** A wishlist item targeting a box of the tree, before `box_id` is set to its target. */
export type SourceWishlistItemRow = Omit<SourceTreeItemRow, "box_id">

export interface SourceValueRow {
  item_id: string
  value: number | string
  recorded_at: string
}

export interface LoadedItems {
  rows: SourceItemRow[]
  /** Every value point of the items, oldest first. */
  history: SourceValueRow[]
}

export interface LoadedTrees {
  boxes: SourceBoxRow[]
  /** Collection items whose `box_id` is in the trees. */
  items: SourceTreeItemRow[]
  /** Wishlist items whose `wishlist_target_box_id` is in the trees. */
  wishlistItems: SourceWishlistItemRow[]
  /** Every value point of those items, oldest first. */
  history: SourceValueRow[]
}

/** The reads behind copy and paste, for one backend. All are scoped to `userId`. */
export interface CopySource {
  /**
   * The user's items with these ids (deduplicated by the caller) with photos
   * and tag ids, and their value history. Throws "Some source items could not
   * be found" when any id is not one of the user's items.
   */
  loadItems(userId: string, ids: string[]): Promise<LoadedItems>
  /**
   * The box trees under these roots (deduplicated by the caller): the boxes,
   * their collection and wishlist items, and the items' value history. Throws
   * "Some source boxes could not be found" when a root is not the user's box.
   */
  loadTrees(userId: string, rootIds: string[]): Promise<LoadedTrees>
  /** How many collection (non-wishlist) items sit in the trees under these roots. */
  countCollectionItems(userId: string, rootIds: string[]): Promise<number>
}

export const SOURCE_ITEMS_MISSING = "Some source items could not be found"
export const SOURCE_BOXES_MISSING = "Some source boxes could not be found"
