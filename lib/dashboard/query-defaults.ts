import type { QueryClient } from "@tanstack/react-query"
import {
  BOX_SPARKLINES_QUERY_KEY,
  BOX_STATS_QUERY_KEY,
  STATS_SNAPSHOT_QUERY_KEY,
  dashboardKeys,
} from "@/lib/dashboard/query-keys"

/**
 * The collection's data never goes out of date by age. It is read again only
 * when an edit invalidates it (`lib/dashboard/invalidate.ts`).
 */
export const COLLECTION_STALE_TIME = Infinity

/** How long a folder no longer on screen stays in memory, so a return to it draws at once. */
export const COLLECTION_GC_TIME = 30 * 60_000

/**
 * The freshness policy of the signed-in collection: everything under
 * `["dashboard"]` and the stats keys.
 *
 * What the dashboard has loaded stays as it is until something edits it:
 * boxes, items, wishlist items, tags, sharing settings and stats alike. Every
 * edit made in the app invalidates what it changed, on the dashboard and on
 * the pages that share its cache (search, wishlist, settings). Nothing is read
 * again because time passed or because the window regained focus.
 *
 * The owner is not expected to edit on two devices at once. A change made
 * elsewhere shows after a page reload: the server renders the top level
 * afresh, and what was kept across the reload (`lib/query/persist`) is marked
 * out of date and read again on first use.
 *
 * Other keys (social, public profiles) keep the client's defaults.
 */
export function applyCollectionQueryDefaults(client: QueryClient): void {
  const editOnly = {
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  }
  client.setQueryDefaults(dashboardKeys.all, editOnly)
  client.setQueryDefaults([STATS_SNAPSHOT_QUERY_KEY], editOnly)
  client.setQueryDefaults([BOX_STATS_QUERY_KEY], editOnly)
  client.setQueryDefaults([BOX_SPARKLINES_QUERY_KEY], editOnly)
}
