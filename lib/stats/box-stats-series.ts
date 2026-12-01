/**
 * Owner box stats, as pure functions: the one definition of "value over time"
 * behind `GET /api/boxes/[boxId]/stats` and the batched sparkline route.
 *
 * Nothing here touches the database: `loadBoxStatsSeries`
 * (`lib/services/boxes/load-box-stats.ts`) loads the rows (collection items in
 * scope plus their value history) and passes them in.
 */

import { aggregateItems, combineAggregates } from "@/lib/stats/stats-aggregate"

export interface ValuePoint {
  /** YYYY-MM-DD. */
  date: string
  value: number
}

export interface AcquisitionPoint {
  /** YYYY-MM-DD. */
  date: string
  cumulativeAcquisition: number
}

/** The item columns the stats read. Numerics may arrive as numbers or numeric strings. */
export interface BoxStatsItemRow {
  id: string
  current_value: number | string | null
  acquisition_date: string | null
  acquisition_price: number | string | null
}

export interface BoxStatsValueRecord {
  item_id: string
  value: number | string
  recorded_at: string
}

export interface ItemValueRecord {
  recorded_at: string
  value: number
}

export interface BoxStatsSeries {
  /** One point per day any item in scope recorded a value, plus today. Ascending. */
  valueHistory: ValuePoint[]
  /** Running acquisition total, one point per acquisition day. Ascending. */
  acquisitionHistory: AcquisitionPoint[]
  currentValue: number
  totalAcquisition: number
}

/** Today as the stats route sees it: the UTC calendar day. */
export function statsToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/** Group value history by item, each item's records oldest first. */
export function groupValueRecordsByItem(
  records: readonly BoxStatsValueRecord[]
): Map<string, ItemValueRecord[]> {
  const byItem = new Map<string, ItemValueRecord[]>()
  for (const record of records) {
    let list = byItem.get(record.item_id)
    if (!list) {
      list = []
      byItem.set(record.item_id, list)
    }
    list.push({
      recorded_at: record.recorded_at,
      value: parseFloat(String(record.value)),
    })
  }
  // Ordered by code unit, not `localeCompare`: `buildBoxStats` walks these with `<=`.
  byItem.forEach((list) => {
    list.sort((a, b) => (a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : 0))
  })
  return byItem
}

/**
 * Value and acquisition series for one scope.
 *
 * The work is done on daily changes (`lib/stats/stats-aggregate.ts`): one pass
 * over the items and their records, then one over the days. Amounts are summed
 * in whole cents, so the figures are exact.
 *
 * @param items collection items in scope (a box and all boxes nested in it, or the whole collection)
 * @param recordsByItem value history from `groupValueRecordsByItem`; records of
 *   items outside `items` are ignored, so one map can serve many scopes
 * @param today `statsToday()`
 */
export function buildBoxStats(
  items: readonly BoxStatsItemRow[],
  recordsByItem: ReadonlyMap<string, readonly ItemValueRecord[]>,
  today: string
): BoxStatsSeries {
  return combineAggregates([aggregateItems(items, recordsByItem, today)], today)
}

/**
 * Carry the acquisition total forward to the latest date either series reaches, so the cost
 * line ends where the value line does. `useBoxStats` and the sparkline both chart this.
 */
export function extendAcquisitionToLatestDate(
  valueHistory: readonly ValuePoint[],
  acquisitionHistory: readonly AcquisitionPoint[]
): AcquisitionPoint[] {
  const base = acquisitionHistory.map((p) => ({
    date: p.date,
    cumulativeAcquisition: p.cumulativeAcquisition,
  }))
  const allDates = [...valueHistory.map((p) => p.date), ...acquisitionHistory.map((p) => p.date)].filter(Boolean)
  if (allDates.length === 0 || base.length === 0) return base
  const endDate = allDates.reduce((a, b) => (a >= b ? a : b))
  const last = base[base.length - 1]
  if (last.date < endDate) {
    return [...base, { date: endDate, cumulativeAcquisition: last.cumulativeAcquisition }]
  }
  return base
}

/** One row per date with both figures: what a chart of the two series draws. */
export interface MergedStatsPoint {
  date: string
  value: number
  cumulativeAcquisition: number
}

/**
 * Put both series on one shared set of dates (every date either has), with no gaps:
 * on each date a series shows its latest figure on or before that date, and 0 before its
 * first figure (the "zero fill"). Nothing was owned or valued yet, so 0 is the true figure,
 * and it gives both lines the same start and end.
 *
 * The overlay chart, the two separate charts and the box-card sparkline all draw this, so the
 * owner sees a box the same wherever it is graphed. A public profile's figures come from the SQL
 * function `sharing_read_stats`, which values each item by the same rule as `buildBoxStats`
 * (UTC days; an item with no value history at its current value on every day) but reports
 * one point per day, month or year bucket.
 */
export function mergeStatsSeries(
  valueData: readonly ValuePoint[],
  acquisitionData: readonly AcquisitionPoint[]
): MergedStatsPoint[] {
  const dates = Array.from(
    new Set([...valueData.map((p) => p.date), ...acquisitionData.map((p) => p.date)])
  )
    .filter(Boolean)
    .sort()
  if (dates.length === 0) return []

  const values = [...valueData].sort((a, b) => a.date.localeCompare(b.date))
  const acquisitions = [...acquisitionData].sort((a, b) => a.date.localeCompare(b.date))
  let v = 0
  let a = 0
  let value = 0
  let cumulativeAcquisition = 0
  return dates.map((date) => {
    while (v < values.length && values[v].date <= date) value = Number(values[v++].value)
    while (a < acquisitions.length && acquisitions[a].date <= date) {
      cumulativeAcquisition = Number(acquisitions[a++].cumulativeAcquisition)
    }
    return { date, value, cumulativeAcquisition }
  })
}

/**
 * The points of an ascending series inside the range. When the series began before `fromDate`
 * and has no point on it, the range opens with the figure carried in from the last earlier
 * point: without it the line would read as starting from nothing.
 */
function sliceSeriesToRange<T extends { date: string }>(
  points: readonly T[],
  fromDate?: string,
  toDate?: string
): T[] {
  const kept = points.filter(
    (p) => (!fromDate || p.date >= fromDate) && (!toDate || p.date <= toDate)
  )
  if (!fromDate || (toDate && toDate < fromDate) || kept[0]?.date === fromDate) return kept
  let carriedIn: T | undefined
  for (const point of points) {
    if (point.date >= fromDate) break
    carriedIn = point
  }
  return carriedIn ? [{ ...carriedIn, date: fromDate }, ...kept] : kept
}

/** The route's `fromDate` / `toDate` filter (inclusive, YYYY-MM-DD). Totals are not filtered. */
export function filterBoxStatsByDateRange(
  stats: BoxStatsSeries,
  fromDate?: string,
  toDate?: string
): BoxStatsSeries {
  return {
    ...stats,
    valueHistory: sliceSeriesToRange(stats.valueHistory, fromDate, toDate),
    acquisitionHistory: sliceSeriesToRange(stats.acquisitionHistory, fromDate, toDate),
  }
}
