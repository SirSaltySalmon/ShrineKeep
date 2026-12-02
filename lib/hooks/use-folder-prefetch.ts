"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { getDashboardBrowserReads, type DashboardBrowserReads } from "@/lib/data/dashboard/client"
import { folderItemsQueryOptions, folderUnacquiredQueryOptions } from "@/lib/hooks/dashboard-folder-queries"

interface UseFolderPrefetchParams {
  userId: string | undefined
  supabase: any
  /** The search box text; the folder is read for its trimmed form, as the dashboard will. */
  searchQuery: string
  /** The folder on screen (`null` for the top level). Its own queries are already live. */
  currentBoxId: string | null
}

/**
 * Starts the reads of one folder (`null` for the top level) ahead of a click: its items for the
 * current search and, inside a box, its wishlist. Box lists are not prefetched here.
 *
 * `prefetchQuery` leaves a fresh entry alone and joins a read already in flight, so calling this
 * again for the same folder costs nothing. Errors are swallowed; the real query retries them.
 */
export function prefetchFolderData(
  queryClient: QueryClient,
  reads: DashboardBrowserReads,
  userId: string | undefined,
  boxId: string | null,
  search: string,
): Promise<void> {
  if (!userId) return Promise.resolve()
  const pending: Array<Promise<void>> = [
    queryClient.prefetchQuery(folderItemsQueryOptions(reads, userId, boxId, search)),
  ]
  if (boxId) {
    pending.push(queryClient.prefetchQuery(folderUnacquiredQueryOptions(reads, userId, boxId)))
  }
  return Promise.all(pending).then(() => undefined)
}

/**
 * The dashboard's `prefetchFolder(boxId)`, bound to the signed-in owner and the current search.
 *
 * The folder on screen is skipped: refetching a stale entry that the grid is showing would put
 * the grid back under its skeletons without a click. The function keeps its identity while the
 * search text changes, so typing does not re-render every card that holds it.
 */
export function useFolderPrefetch({ userId, supabase, searchQuery, currentBoxId }: UseFolderPrefetchParams) {
  const queryClient = useQueryClient()
  const reads = useMemo(() => getDashboardBrowserReads(supabase), [supabase])
  const trimmedSearch = searchQuery.trim()

  const latest = useRef({ trimmedSearch, currentBoxId })
  useEffect(() => {
    latest.current = { trimmedSearch, currentBoxId }
  }, [trimmedSearch, currentBoxId])

  return useCallback(
    (boxId: string | null) => {
      if (boxId === latest.current.currentBoxId) return
      void prefetchFolderData(queryClient, reads, userId, boxId, latest.current.trimmedSearch)
    },
    [queryClient, reads, userId],
  )
}
