import type { Box, Tag } from "@/lib/types"

/**
 * Rows exactly as PostgREST returns them (`select("*")`, items with
 * `photos (*), item_tags ( tag:tags (*) )`). Callers normalize them with
 * `normalizeBox` / `normalizeItem` / `sortTagsByColorThenName` as before.
 */
export type BoxRow = Box
export type ItemRow = Record<string, unknown> & { id: string }
export type TagRow = Tag

export interface FolderBoxes {
  /** Boxes directly inside the folder (root when `parentBoxId` is null), by `position`. */
  boxes: BoxRow[]
  /** Descendant count of every box the user owns (`countDescendantsById`): every box has a key. */
  descendantCounts: Record<string, number>
  /** Direct child-box counts (`countChildBoxesByParent`): `root` always, other boxes only when non-zero. */
  childBoxCounts: Record<string, number>
}

export interface DashboardRoot extends FolderBoxes {
  /** Owned, non-wishlist items in no box, by `position`. */
  items: ItemRow[]
  tags: TagRow[]
}

/** The owner's dashboard reads, in domain terms. */
export interface DashboardData {
  /** Everything the server render needs for the root view. */
  loadRoot(userId: string): Promise<DashboardRoot>
  listFolderBoxes(userId: string, parentBoxId: string | null): Promise<FolderBoxes>
  /** Owned, non-wishlist items in the box (root when null), optionally filtered by name/description. */
  listFolderItems(userId: string, boxId: string | null, search: string): Promise<ItemRow[]>
  /** Wishlist items targeting the box, newest first. */
  listWishlistForBox(userId: string, boxId: string): Promise<ItemRow[]>
  listTags(userId: string): Promise<TagRow[]>
  /** Root-first chain of boxes from the top level down to `boxId`. */
  getBoxPath(userId: string, boxId: string): Promise<BoxRow[]>
}
