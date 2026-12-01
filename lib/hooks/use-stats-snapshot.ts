"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
import { STATS_SNAPSHOT_QUERY_KEY } from "@/lib/dashboard/query-keys"
import {
  indexStatsSnapshot,
  type StatsSnapshot,
  type StatsSnapshotIndex,
} from "@/lib/stats/stats-snapshot"

export { STATS_SNAPSHOT_QUERY_KEY }

/**
 * Whether this collection was found too large for a snapshot. Kept for the
 * life of the page, so each refresh does not ask again only to be refused.
 */
let tooLarge = false
const listeners = new Set<() => void>()

function markTooLarge(): void {
  if (tooLarge) return
  tooLarge = true
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** For tests. */
export function resetStatsSnapshotMode(): void {
  tooLarge = false
}

/**
 * The collection's stats snapshot, or null when the server says it is too
 * large for one.
 *
 * Pass the snapshot already held as `current`: its revision goes with the
 * request, and when the collection has not changed since, the server reads
 * nothing and `current` itself is returned (the same object, so nothing that
 * was computed from it is computed again).
 */
export async function fetchStatsSnapshot(
  signal?: AbortSignal,
  current?: StatsSnapshot | null
): Promise<StatsSnapshot | null> {
  const params = new URLSearchParams()
  if (current?.revision) {
    params.set("have", current.revision)
    params.set("today", current.today)
  }
  const query = params.toString()
  const res = await fetch(`/api/boxes/stats-snapshot${query ? `?${query}` : ""}`, { signal })
  if (!res.ok) throw new Error("Failed to load stats snapshot")
  const data = (await res.json()) as { snapshot?: Partial<StatsSnapshot>; tooLarge?: boolean; unchanged?: boolean }
  if (data.tooLarge) return null
  if (data.unchanged && current) return current
  if (!data.snapshot || typeof data.snapshot.today !== "string") throw new Error("Failed to load stats snapshot")
  return {
    today: data.snapshot.today,
    revision: data.snapshot.revision ?? null,
    boxes: data.snapshot.boxes ?? [],
    aggregates: data.snapshot.aggregates ?? {},
  }
}

export interface UseStatsSnapshotOptions {
  enabled?: boolean
  /** Change to read the snapshot again (the dashboard's `statsRefreshKey`). */
  refreshKey?: number
  /**
   * What the caller is showing (a box id, a list of card ids). When it changes
   * and the snapshot is older than its stale time, the snapshot is read again
   * in the background, so moving around the dashboard still picks up changes
   * made elsewhere. The figures on screen stay until the new ones arrive.
   */
  revalidateKey?: string
}

export interface UseStatsSnapshotResult {
  /**
   * `loading`: no snapshot yet. `ready`: `index` holds one. `fallback`: there
   * is none to use (too large, or the read failed), so the caller asks the
   * per-box routes instead.
   */
  status: "loading" | "ready" | "fallback"
  index: StatsSnapshotIndex | null
  /** True while a read is in flight, including a background one. */
  isFetching: boolean
}

/**
 * The one stats snapshot the dashboard's panel, dialog and box cards share.
 * Every caller with the same `refreshKey` uses the same request and the same
 * index, so a figure worked out for one is reused by the others.
 */
export function useStatsSnapshot(options: UseStatsSnapshotOptions = {}): UseStatsSnapshotResult {
  const { enabled = true, refreshKey = 0, revalidateKey = "" } = options
  const refused = useSyncExternalStore(
    subscribe,
    () => tooLarge,
    () => false
  )
  const active = enabled && !refused
  const queryClient = useQueryClient()

  const query = useQuery({
    queryKey: [STATS_SNAPSHOT_QUERY_KEY, refreshKey],
    enabled: active,
    staleTime: 60_000,
    gcTime: 5 * 60_000,
    // The per-box routes take over when this fails: one retry, not three, before they do.
    retry: 1,
    // Keep the figures on screen while a new refresh key reads the snapshot again.
    placeholderData: keepPreviousData,
    queryFn: async ({ signal, queryKey }) => {
      // The newest snapshot held under any refresh key: after an edit that did not touch the
      // stats, or a background revalidation, the server only has to say "unchanged".
      let held = queryClient.getQueryData<StatsSnapshot | null>(queryKey) ?? null
      if (!held) {
        queryClient.getQueriesData<StatsSnapshot | null>({ queryKey: [STATS_SNAPSHOT_QUERY_KEY] }).forEach(([, data]) => {
          if (data && data.revision && (!held || !held.revision || Number(data.revision) > Number(held.revision))) {
            held = data
          }
        })
      }
      const snapshot = await fetchStatsSnapshot(signal, held)
      if (!snapshot) markTooLarge()
      return snapshot
    },
  })

  const { data, isStale, isFetching, refetch } = query
  useEffect(() => {
    if (active && data && isStale) void refetch({ cancelRefetch: false })
    // Only a move to another scope revalidates: `isStale` turning true on its own must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revalidateKey])

  const index = useMemo(() => (data ? indexStatsSnapshot(data) : null), [data])

  if (refused || data === null || (query.isError && !data)) {
    return { status: "fallback", index: null, isFetching: false }
  }
  if (!index) return { status: "loading", index: null, isFetching: active && isFetching }
  return { status: "ready", index, isFetching: active && isFetching }
}
