import type { Query, QueryClient } from "@tanstack/react-query"
import {
  BOX_SPARKLINES_QUERY_KEY,
  BOX_STATS_QUERY_KEY,
  STATS_SNAPSHOT_QUERY_KEY,
  dashboardKeys,
} from "@/lib/dashboard/query-keys"

/** How long the dashboard's folders stay fresh. Every edit invalidates them, so this only bounds changes made elsewhere. */
export const COLLECTION_STALE_TIME = 10 * 60_000

/** How long a folder no longer on screen stays in memory, so a return to it draws at once. */
export const COLLECTION_GC_TIME = 30 * 60_000

/** A folder older than this is read again when the window regains focus. */
export const COLLECTION_FOCUS_REFETCH_AFTER = 60_000

/** The same for the stats: they change only with the collection, so they wait longer. */
export const STATS_FOCUS_REFETCH_AFTER = 5 * 60_000

/**
 * The dashboard data that is read again only after an edit: never because it
 * got old, and never because the window regained focus. The second element of
 * their keys in `dashboardKeys`.
 */
export const EDIT_ONLY_KINDS = ["tags", "unacquired", "owner-sharing"] as const

/**
 * A `refetchOnWindowFocus` that reads again when the data is older than
 * `maxAge`, whatever its stale time says. `"always"` is needed: `true` would
 * still wait for the query to go stale.
 */
export function refetchOnFocusAfter(maxAge: number) {
  return (query: Query<any, any, any, any>): "always" | false =>
    Date.now() - query.state.dataUpdatedAt > maxAge ? "always" : false
}

/**
 * The freshness policy of the signed-in collection: everything under
 * `["dashboard"]` and the stats keys.
 *
 * The data is kept for long because the dashboard's own edits invalidate it
 * (`lib/dashboard/invalidate.ts`), so moving between boxes does not read
 * again what the user just saw. Boxes, items and stats changed in another tab
 * or device are picked up when the window comes back after a while.
 *
 * Tags, wishlist items and sharing settings are read again only when an edit
 * invalidates them (`EDIT_ONLY_KINDS`): they change rarely, and coming back to
 * the tab is no reason to ask for them.
 *
 * Other keys (social, public profiles) keep the client's defaults.
 */
export function applyCollectionQueryDefaults(client: QueryClient): void {
  client.setQueryDefaults(dashboardKeys.all, {
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    refetchOnWindowFocus: refetchOnFocusAfter(COLLECTION_FOCUS_REFETCH_AFTER),
  })
  // Registered after the prefix above, so for these kinds it wins.
  EDIT_ONLY_KINDS.forEach((kind) => {
    client.setQueryDefaults([...dashboardKeys.all, kind], {
      staleTime: Infinity,
      refetchOnWindowFocus: false,
    })
  })
  const statsDefaults = {
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    refetchOnWindowFocus: refetchOnFocusAfter(STATS_FOCUS_REFETCH_AFTER),
  }
  client.setQueryDefaults([STATS_SNAPSHOT_QUERY_KEY], statsDefaults)
  client.setQueryDefaults([BOX_STATS_QUERY_KEY], statsDefaults)
  client.setQueryDefaults([BOX_SPARKLINES_QUERY_KEY], statsDefaults)
}
