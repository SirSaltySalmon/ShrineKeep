import { useQueryClient, type InvalidateOptions, type QueryClient } from "@tanstack/react-query"
import {
  BOX_SPARKLINES_QUERY_KEY,
  BOX_STATS_QUERY_KEY,
  STATS_SNAPSHOT_QUERY_KEY,
  dashboardKeys,
} from "@/lib/dashboard/query-keys"

/*
 * Invalidation of the signed-in collection's cache.
 *
 * `invalidateQueries` reads again only the queries on screen and marks the
 * rest stale, so a broad invalidation is cheap: a folder not on screen is
 * read when it is next opened, not now. The keys are long-lived
 * (`lib/dashboard/query-defaults.ts`), so an edit that changes the collection
 * has to come through here or the change stays hidden until the data ages
 * out.
 */

/**
 * Every stats key: the snapshot and the per-box fallbacks. The snapshot
 * refetches with its revision, so when the edit did not touch the figures the
 * server only says "unchanged".
 */
export async function invalidateCollectionStats(
  queryClient: QueryClient,
  options?: InvalidateOptions
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [STATS_SNAPSHOT_QUERY_KEY] }, options),
    queryClient.invalidateQueries({ queryKey: [BOX_STATS_QUERY_KEY] }, options),
    queryClient.invalidateQueries({ queryKey: [BOX_SPARKLINES_QUERY_KEY] }, options),
  ])
}

/**
 * Everything the dashboard holds: folders, items, wishlists, tags, sharing
 * and the stats. For pages that change the collection without knowing which
 * folders the change reaches (search, the wishlist page, tag settings).
 */
export async function invalidateCollectionCaches(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: dashboardKeys.all }),
    invalidateCollectionStats(queryClient),
  ])
}

/** Every folder's items and wishlist items, for a change made where the owner id is not at hand. */
export async function invalidateItemLists(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [...dashboardKeys.all, "items"] }),
    queryClient.invalidateQueries({ queryKey: [...dashboardKeys.all, "unacquired"] }),
  ])
}

/** The tag lists, after a tag is created where the owner id is not at hand. */
export async function invalidateTagLists(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: [...dashboardKeys.all, "tags"] })
}

/**
 * The invalidations above bound to this page's `QueryClient`, for components
 * that change the collection.
 */
export function useCollectionInvalidation() {
  const queryClient = useQueryClient()
  return {
    invalidateStats: (options?: InvalidateOptions) => invalidateCollectionStats(queryClient, options),
    invalidateAll: () => invalidateCollectionCaches(queryClient),
    invalidateItems: () => invalidateItemLists(queryClient),
    invalidateTags: () => invalidateTagLists(queryClient),
  }
}
