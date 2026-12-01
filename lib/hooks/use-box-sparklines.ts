"use client"

import { useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  BOX_SPARKLINE_MAX_BOXES,
  isBoxSparklineId,
  type BoxSparklineSeries,
  type BoxSparklinesResponse,
} from "@/lib/stats/box-sparkline"
import { snapshotSparklines } from "@/lib/stats/stats-snapshot"
import { BOX_SPARKLINES_QUERY_KEY, boxSparklinesKey } from "@/lib/dashboard/query-keys"
import { COLLECTION_GC_TIME, COLLECTION_STALE_TIME } from "@/lib/dashboard/query-defaults"
import { useStatsSnapshot } from "@/lib/hooks/use-stats-snapshot"

export { BOX_SPARKLINES_QUERY_KEY }

export type BoxSparklineMap = Record<string, BoxSparklineSeries>

export interface UseBoxSparklinesOptions {
  /** When false, skip fetching (e.g. while the grid shows skeleton cards). */
  enabled?: boolean
  /** The signed-in owner, whose boxes these are. Nothing is read without one. */
  ownerId?: string
}

export interface UseBoxSparklinesResult {
  /** Box id to series. A box is missing until its series has loaded (or if the request failed). */
  sparklines: BoxSparklineMap
  /** True during the first load, before any series is available. */
  loading: boolean
  /** True while refetching with earlier series still on screen. */
  isRefreshing: boolean
  isError: boolean
}

const NO_SPARKLINES: BoxSparklineMap = {}

/**
 * The ids worth asking for, as a stable string: real box ids only (skeleton
 * fixtures and other placeholders are dropped), lower-cased, de-duplicated and
 * sorted, so reordering cards does not refetch.
 */
export function sparklineIdsKey(boxIds: readonly string[]): string {
  const unique = new Set<string>()
  for (const id of boxIds) {
    if (isBoxSparklineId(id)) unique.add(id.toLowerCase())
  }
  return Array.from(unique).sort().join(",")
}

/** One round trip per `BOX_SPARKLINE_MAX_BOXES` ids: a single request for any ordinary grid. */
export async function fetchBoxSparklines(
  boxIds: readonly string[],
  signal?: AbortSignal
): Promise<BoxSparklineMap> {
  if (boxIds.length === 0) return {}
  const batches: string[][] = []
  for (let i = 0; i < boxIds.length; i += BOX_SPARKLINE_MAX_BOXES) {
    batches.push(boxIds.slice(i, i + BOX_SPARKLINE_MAX_BOXES))
  }
  const pages = await Promise.all(
    batches.map(async (batch) => {
      const res = await fetch("/api/boxes/sparklines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boxIds: batch }),
        signal,
      })
      if (!res.ok) throw new Error("Failed to load box sparklines")
      const data = (await res.json()) as Partial<BoxSparklinesResponse>
      return data.sparklines ?? {}
    })
  )
  return Object.assign({}, ...pages) as BoxSparklineMap
}

/**
 * Sparkline series for the box cards on screen.
 *
 * They are worked out from the dashboard's shared stats snapshot
 * (`useStatsSnapshot`), so a grid of other boxes costs no request. Only a
 * collection too large for a snapshot fetches them together from
 * `POST /api/boxes/sparklines`, as before.
 *
 * Call it once where the list of boxes is known (the grid), not in each card.
 * Look a card's series up with `sparklines[box.id]`.
 */
export function useBoxSparklines(
  boxIds: readonly string[],
  options: UseBoxSparklinesOptions = {}
): UseBoxSparklinesResult {
  const { enabled = true, ownerId } = options
  const idsKey = sparklineIdsKey(boxIds)
  const ids = useMemo(() => (idsKey ? idsKey.split(",") : []), [idsKey])
  const queryEnabled = enabled && ids.length > 0 && Boolean(ownerId)

  const snapshot = useStatsSnapshot({ enabled: queryEnabled, ownerId, revalidateKey: idsKey })
  const fromSnapshot = useMemo(
    () =>
      queryEnabled && snapshot.status === "ready" && snapshot.index
        ? snapshotSparklines(snapshot.index, ids)
        : null,
    [queryEnabled, snapshot.status, snapshot.index, ids]
  )

  const perRequest = queryEnabled && snapshot.status === "fallback"
  const query = useQuery({
    queryKey: boxSparklinesKey(ownerId, idsKey),
    enabled: perRequest,
    // Kept as long as the folders: every edit invalidates it (lib/dashboard/invalidate.ts).
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    // The read behind this is heavy and a card without its line is still a card: one retry, not three.
    retry: 1,
    // Keep the lines on screen while a changed id list refetches; never another owner's.
    placeholderData: (previousData: BoxSparklineMap | undefined, previousQuery) =>
      previousQuery?.queryKey[1] === ownerId ? previousData : undefined,
    queryFn: ({ signal }) => fetchBoxSparklines(ids, signal),
  })

  return {
    sparklines: fromSnapshot ?? (perRequest ? query.data : undefined) ?? NO_SPARKLINES,
    loading: queryEnabled && (perRequest ? query.isLoading : snapshot.status === "loading"),
    isRefreshing:
      queryEnabled &&
      (perRequest ? query.isFetching && !query.isLoading : snapshot.status === "ready" && snapshot.isFetching),
    isError: perRequest ? query.isError : false,
  }
}
