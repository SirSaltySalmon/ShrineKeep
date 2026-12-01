"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { STATS_SNAPSHOT_QUERY_KEY, statsSnapshotKey } from "@/lib/dashboard/query-keys"
import { COLLECTION_GC_TIME, COLLECTION_STALE_TIME } from "@/lib/dashboard/query-defaults"
import {
  indexStatsSnapshot,
  type StatsSnapshot,
  type StatsSnapshotIndex,
} from "@/lib/stats/stats-snapshot"

export { STATS_SNAPSHOT_QUERY_KEY }

/**
 * The owners whose collection was found too large for a snapshot. Kept for
 * the life of the page, so each refresh does not ask again only to be
 * refused; per owner, so another account signed in later still gets one.
 */
let tooLargeOwners: Record<string, true> = {}
const listeners = new Set<() => void>()

function markTooLarge(ownerId: string): void {
  if (tooLargeOwners[ownerId]) return
  tooLargeOwners = { ...tooLargeOwners, [ownerId]: true }
  listeners.forEach((listener) => listener())
}

/** Whether `ownerId`'s collection was refused a snapshot during this page's life. */
export function isStatsSnapshotTooLarge(ownerId: string | undefined): boolean {
  return Boolean(ownerId && tooLargeOwners[ownerId])
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** For tests. */
export function resetStatsSnapshotMode(): void {
  tooLargeOwners = {}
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
  /**
   * The signed-in owner. The snapshot is cached under this id; nothing is read
   * without one. Edits read it again through `invalidateCollectionStats`.
   */
  ownerId?: string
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
 * Every caller for the same owner uses the same request and the same index,
 * so a figure worked out for one is reused by the others.
 */
export function useStatsSnapshot(options: UseStatsSnapshotOptions = {}): UseStatsSnapshotResult {
  const { enabled = true, ownerId, revalidateKey = "" } = options
  const refused = useSyncExternalStore(
    subscribe,
    () => isStatsSnapshotTooLarge(ownerId),
    () => false
  )
  const active = enabled && Boolean(ownerId) && !refused
  const queryClient = useQueryClient()

  const query = useQuery({
    queryKey: statsSnapshotKey(ownerId),
    enabled: active,
    // Kept as long as the folders: every edit invalidates it (lib/dashboard/invalidate.ts).
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    // The per-box routes take over when this fails: one retry, not three, before they do.
    retry: 1,
    queryFn: async ({ signal, queryKey }) => {
      // The snapshot already held, if any: after an edit that did not touch the stats, or a
      // background revalidation, the server only has to say "unchanged". The figures on
      // screen stay until the answer arrives.
      const held = queryClient.getQueryData<StatsSnapshot | null>(queryKey) ?? null
      const snapshot = await fetchStatsSnapshot(signal, held)
      if (!snapshot && ownerId) markTooLarge(ownerId)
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
