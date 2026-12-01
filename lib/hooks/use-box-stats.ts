"use client"

import { useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  extendAcquisitionToLatestDate,
  filterBoxStatsByDateRange,
  type AcquisitionPoint,
  type BoxStatsSeries,
  type ValuePoint,
} from "@/lib/stats/box-stats-series"
import { snapshotScopeStats, STATS_SNAPSHOT_ROOT } from "@/lib/stats/stats-snapshot"
import { useStatsSnapshot } from "@/lib/hooks/use-stats-snapshot"
import { boxStatsKey } from "@/lib/dashboard/query-keys"
import { COLLECTION_GC_TIME, COLLECTION_STALE_TIME } from "@/lib/dashboard/query-defaults"

export type { AcquisitionPoint, ValuePoint }

export interface ValueChartPoint {
  date: string
  value: number
}

export interface AcquisitionChartPoint {
  date: string
  cumulativeAcquisition: number
}

export interface UseBoxStatsOptions {
  /** When false, skip fetching (e.g. when dialog is closed). */
  enabled?: boolean
  /** The signed-in owner, whose stats these are. Nothing is read without one. */
  ownerId?: string
  /** Filter series to dates >= fromDate (YYYY-MM-DD). */
  fromDate?: string
  /** Filter series to dates <= toDate (YYYY-MM-DD). */
  toDate?: string
}

export interface UseBoxStatsResult {
  valueHistory: ValuePoint[]
  acquisitionHistory: AcquisitionPoint[]
  valueChartData: ValueChartPoint[]
  acquisitionChartData: AcquisitionChartPoint[]
  currentValue: number
  totalAcquisition: number
  profit: number
  /** True during a box's first load, before it has any figures to show. */
  loading: boolean
  /** True while refetching with the same box's earlier figures still on screen (date range change or an edit). */
  isRefreshing: boolean
}

interface BoxStatsResponse {
  valueHistory: ValuePoint[]
  acquisitionHistory: AcquisitionPoint[]
  currentValue: number
  totalAcquisition: number
}

const NO_STATS: BoxStatsSeries = {
  valueHistory: [],
  acquisitionHistory: [],
  currentValue: 0,
  totalAcquisition: 0,
}

/**
 * Stats of one box (`"root"` for the whole collection).
 *
 * The figures come from the dashboard's shared stats snapshot
 * (`useStatsSnapshot`), so another box, or another date range, is worked out
 * in the browser with no request. Only a collection too large for a snapshot
 * asks `GET /api/boxes/[boxId]/stats` for each box, as before.
 */
export function useBoxStats(
  boxId: string,
  options: UseBoxStatsOptions = {}
): UseBoxStatsResult {
  const { enabled = true, ownerId, fromDate, toDate } = options
  const queryEnabled = enabled && Boolean(boxId) && Boolean(ownerId)
  const snapshot = useStatsSnapshot({ enabled: queryEnabled, ownerId, revalidateKey: boxId })
  const fromSnapshot = useMemo(() => {
    if (!queryEnabled || snapshot.status !== "ready" || !snapshot.index) return null
    // Postgres hands uuids back in lower case; match that so the lookup lines up.
    const scope = boxId === STATS_SNAPSHOT_ROOT ? STATS_SNAPSHOT_ROOT : boxId.toLowerCase()
    const stats = snapshotScopeStats(snapshot.index, scope) ?? NO_STATS
    return filterBoxStatsByDateRange(stats, fromDate, toDate)
  }, [queryEnabled, snapshot.status, snapshot.index, boxId, fromDate, toDate])

  const perBox = queryEnabled && snapshot.status === "fallback"
  const query = useQuery({
    queryKey: boxStatsKey(ownerId, boxId, fromDate ?? "", toDate ?? ""),
    enabled: perBox,
    // Kept as long as the folders: every edit invalidates it (lib/dashboard/invalidate.ts).
    staleTime: COLLECTION_STALE_TIME,
    gcTime: COLLECTION_GC_TIME,
    // A new range is a new query: keep this box's last figures on screen while it loads.
    // Another box's (or another owner's) figures are never carried over.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === ownerId && previousQuery?.queryKey[2] === boxId ? previousData : undefined,
    queryFn: async (): Promise<BoxStatsResponse> => {
      const params = new URLSearchParams()
      if (fromDate) params.set("fromDate", fromDate)
      if (toDate) params.set("toDate", toDate)
      const queryString = params.toString()
      const res = await fetch(`/api/boxes/${boxId}/stats${queryString ? `?${queryString}` : ""}`)
      if (!res.ok) {
        throw new Error("Failed to load")
      }
      const data = (await res.json()) as Partial<BoxStatsResponse>
      return {
        valueHistory: data.valueHistory ?? [],
        acquisitionHistory: data.acquisitionHistory ?? [],
        currentValue: data.currentValue ?? 0,
        totalAcquisition: data.totalAcquisition ?? 0,
      }
    },
  })

  const stats = fromSnapshot ?? (perBox ? query.data : undefined)
  const valueHistory = stats?.valueHistory ?? []
  const acquisitionHistory = stats?.acquisitionHistory ?? []
  const currentValue = stats?.currentValue ?? 0
  const totalAcquisition = stats?.totalAcquisition ?? 0

  const profit = currentValue - totalAcquisition
  const valueChartData: ValueChartPoint[] = valueHistory.map((p) => ({
    date: p.date,
    value: p.value,
  }))
  const acquisitionChartData: AcquisitionChartPoint[] = extendAcquisitionToLatestDate(
    valueHistory,
    acquisitionHistory
  )

  return {
    valueHistory,
    acquisitionHistory,
    valueChartData,
    acquisitionChartData,
    currentValue,
    totalAcquisition,
    profit,
    loading: queryEnabled && (perBox ? query.isLoading : snapshot.status === "loading"),
    isRefreshing:
      queryEnabled && (perBox ? query.isFetching && !query.isLoading : snapshot.status === "ready" && snapshot.isFetching),
  }
}
