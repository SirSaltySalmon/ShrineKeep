"use client"

import { useEffect, useMemo } from "react"
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { dashboardKeys, ROOT_SCOPE } from "@/lib/dashboard/query-keys"
import type { BoxTree } from "@/lib/dashboard/box-tree"
import type { DashboardOwnerSharing } from "@/lib/sharing/box-editor"
import type { Box, Item, Tag } from "@/lib/types"

/** One cache entry the server rendered the page with. */
export interface ServerSeedEntry {
  queryKey: QueryKey
  data: unknown
}

/**
 * Write the entries whose key is not in the cache at all, dated
 * `serverRenderedAt`, and return those that are cached with data older than
 * that, to be written after render. Entries cached with newer data are left
 * alone: the browser read them after the server did.
 *
 * Safe to call during render, as `HydrationBoundary` does: it only creates
 * queries nothing observes yet, so no component is updated while rendering.
 */
export function seedNewQueries(
  client: QueryClient,
  entries: readonly ServerSeedEntry[],
  serverRenderedAt: number
): ServerSeedEntry[] {
  const later: ServerSeedEntry[] = []
  const cache = client.getQueryCache()
  entries.forEach((entry) => {
    const existing = cache.find({ queryKey: entry.queryKey, exact: true })
    if (!existing) client.setQueryData(entry.queryKey, entry.data, { updatedAt: serverRenderedAt })
    else if (existing.state.dataUpdatedAt < serverRenderedAt) later.push(entry)
  })
  return later
}

/** Write the entries whose cached data is still older than `serverRenderedAt`. For after render. */
export function seedOlderQueries(
  client: QueryClient,
  entries: readonly ServerSeedEntry[],
  serverRenderedAt: number
): void {
  const cache = client.getQueryCache()
  entries.forEach((entry) => {
    const existing = cache.find({ queryKey: entry.queryKey, exact: true })
    if (existing && existing.state.dataUpdatedAt >= serverRenderedAt) return
    client.setQueryData(entry.queryKey, entry.data, { updatedAt: serverRenderedAt })
  })
}

export interface UseServerSeedOptions {
  /** The entries to seed, built from the server's props. Called once per `serverRenderedAt`. */
  entries: () => ServerSeedEntry[]
  /** When the server read the data (`Date.now()` there). */
  serverRenderedAt: number | undefined
  /** The server's read failed: seed nothing and have the browser read everything again. */
  loadFailed?: boolean
  /** Prefix to refetch when the load failed. */
  refetchOnFailure?: QueryKey
}

/**
 * Put what the server rendered into the React Query cache, so the page's first
 * render makes no request and a cache left from an earlier visit never shows
 * instead of a newer render. Entries the cache lacks are written during render
 * (before the hooks that read them); entries it holds with older data are
 * replaced in an effect, as `HydrationBoundary` does.
 */
export function useServerSeed({
  entries,
  serverRenderedAt,
  loadFailed = false,
  refetchOnFailure,
}: UseServerSeedOptions): void {
  const client = useQueryClient()

  // Read as "in render": only new queries are written here.
  const later = useMemo(() => {
    if (loadFailed || serverRenderedAt === undefined) return null
    const all = entries()
    return { all, older: seedNewQueries(client, all, serverRenderedAt) }
    // `entries` is a new function each render; the server's data changes only with `serverRenderedAt`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, serverRenderedAt, loadFailed])

  useEffect(() => {
    if (later && later.older.length > 0 && serverRenderedAt !== undefined) {
      seedOlderQueries(client, later.older, serverRenderedAt)
    }
  }, [client, later, serverRenderedAt])

  useEffect(() => {
    // The empty props the page fell back to were taken as fresh data: read for real.
    if (loadFailed && refetchOnFailure) void client.invalidateQueries({ queryKey: refetchOnFailure })
  }, [client, loadFailed, refetchOnFailure])
}

export interface DashboardSeedInput {
  userId: string | undefined
  boxTree: BoxTree | null | undefined
  /** The root's boxes and counts, used when there is no tree. */
  rootBoxes: Box[]
  descendantCounts: Record<string, number>
  childBoxCounts: Record<string, number> | undefined
  rootItems: Item[]
  tags: Tag[]
  ownerSharing: DashboardOwnerSharing | undefined
}

/** The dashboard's cache entries for its root view, in the shapes `useDashboardData` keeps them in. */
export function dashboardSeedEntries(input: DashboardSeedInput): ServerSeedEntry[] {
  const { userId } = input
  if (!userId) return []
  const entries: ServerSeedEntry[] = []
  if (input.boxTree) {
    entries.push({ queryKey: dashboardKeys.tree(userId), data: input.boxTree })
  } else {
    entries.push({
      queryKey: dashboardKeys.boxes(userId, ROOT_SCOPE),
      data: {
        boxes: input.rootBoxes,
        descendantCounts: input.descendantCounts,
        childBoxCounts: input.childBoxCounts,
      },
    })
  }
  entries.push({ queryKey: dashboardKeys.items(userId, ROOT_SCOPE, ""), data: input.rootItems })
  entries.push({ queryKey: dashboardKeys.tags(userId), data: input.tags })
  if (input.ownerSharing) entries.push({ queryKey: dashboardKeys.ownerSharing(userId), data: input.ownerSharing })
  return entries
}
