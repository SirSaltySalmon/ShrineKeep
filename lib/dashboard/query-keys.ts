/**
 * The React Query keys of the signed-in dashboard, in one place.
 *
 * Hooks, prefetching, invalidation and cache persistence all have to agree on
 * these, so none of them writes a key by hand. Everything under `"dashboard"`
 * carries the owner's id in third place; a folder's scope is the box id, or
 * `ROOT_SCOPE` for the top level.
 */

/** The scope of the top level of the collection. */
export const ROOT_SCOPE = "root"

export function folderScope(boxId: string | null | undefined): string {
  return boxId ?? ROOT_SCOPE
}

export const dashboardKeys = {
  /** Prefix of every dashboard key, for invalidating all of it. */
  all: ["dashboard"] as const,
  /** The owner's whole box tree. */
  tree: (userId: string | undefined) => ["dashboard", "tree", userId] as const,
  /** Prefix of every folder's boxes for one owner. */
  boxesOf: (userId: string | undefined) => ["dashboard", "boxes", userId] as const,
  /** The boxes directly inside one folder. */
  boxes: (userId: string | undefined, scope: string) => ["dashboard", "boxes", userId, scope] as const,
  /** Prefix of every folder's items for one owner. */
  itemsOf: (userId: string | undefined) => ["dashboard", "items", userId] as const,
  /** The collection items of one folder, for one search text (`""` for none). The scope is in fourth place. */
  items: (userId: string | undefined, scope: string, search: string) =>
    ["dashboard", "items", userId, scope, search] as const,
  /** Prefix of every folder's wishlist items for one owner. */
  unacquiredOf: (userId: string | undefined) => ["dashboard", "unacquired", userId] as const,
  /** The wishlist items that target one box. */
  unacquired: (userId: string | undefined, scope: string) => ["dashboard", "unacquired", userId, scope] as const,
  tags: (userId: string | undefined) => ["dashboard", "tags", userId] as const,
  ownerSharing: (userId: string | undefined) => ["dashboard", "owner-sharing", userId] as const,
}

/** First element of every stats snapshot key, for `invalidateQueries({ queryKey: [STATS_SNAPSHOT_QUERY_KEY] })`. */
export const STATS_SNAPSHOT_QUERY_KEY = "box-stats-snapshot"

/** First element of every per-box stats key (the fallback for collections too large for a snapshot). */
export const BOX_STATS_QUERY_KEY = "box-stats"

/** First element of every sparkline key (the same fallback). */
export const BOX_SPARKLINES_QUERY_KEY = "box-sparklines"

/**
 * The owner's stats snapshot. One key per owner, with no refresh counter:
 * an edit invalidates it (`invalidateCollectionStats`) and the refetch sends
 * the held revision, so an unchanged collection costs one small round trip.
 */
export const statsSnapshotKey = (ownerId: string | undefined) => [STATS_SNAPSHOT_QUERY_KEY, ownerId] as const

/** One box's stats over one date range (`""` for an open end), for the per-box fallback. */
export const boxStatsKey = (ownerId: string | undefined, boxId: string, fromDate: string, toDate: string) =>
  [BOX_STATS_QUERY_KEY, ownerId, boxId, fromDate, toDate] as const

/** The sparklines of one set of box ids (`sparklineIdsKey`), for the per-request fallback. */
export const boxSparklinesKey = (ownerId: string | undefined, idsKey: string) =>
  [BOX_SPARKLINES_QUERY_KEY, ownerId, idsKey] as const
