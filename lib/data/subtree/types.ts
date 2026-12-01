/**
 * Box subtree reads behind `POST /api/boxes/subtree` and
 * `POST /api/boxes/subtree/count`. Row shapes are what PostgREST returns.
 */
export interface SubtreeValuePoint {
  value: number
  recorded_at: string
}

export interface SubtreeResult {
  /** The given roots the user owns and all their descendants, by position. */
  boxes: Record<string, unknown>[]
  /** Items whose `box_id` is one of those boxes, with `photos`, `item_tags` and `value_history`, by position. */
  items: Record<string, unknown>[]
}

export interface SubtreeData {
  loadSubtree(userId: string, rootIds: string[]): Promise<SubtreeResult>
  /** Collection (non-wishlist) items in the subtrees: the free-tier cap's count. */
  countCollectionItems(userId: string, rootIds: string[]): Promise<number>
}
