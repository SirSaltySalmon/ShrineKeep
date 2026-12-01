import type {
  AcquisitionPoint,
  BoxStatsItemRow,
  BoxStatsSeries,
  ItemValueRecord,
  ValuePoint,
} from "@/lib/stats/box-stats-series"

/**
 * Stats as daily changes, the form every stats figure is computed from.
 *
 * An aggregate describes a group of items (one box's own items, or a whole
 * scope) by what changes on each day instead of by each item's history. Two
 * properties follow:
 *
 * - Building one is a single pass over the items and their value records, and
 *   turning aggregates into a series is a single pass over the days. Nothing
 *   is items x days.
 * - Aggregates add up. A box's stats are the sum of the aggregates of the
 *   boxes in its subtree, so the server can send one small aggregate per box
 *   and the browser can work out any scope.
 *
 * All amounts are whole cents. The columns behind them are `DECIMAL(10,2)`, so
 * nothing is lost, and integer sums come out the same in whatever order they
 * are added: a scope gives the same figures however its items are grouped.
 */
export interface StatsAggregate {
  /** Collection items in the group. Zero means there is nothing to chart. */
  items: number
  /** Sum of current values, in cents. */
  currentValue: number
  /** Sum of acquisition prices, in cents. */
  totalAcquisition: number
  /** Cents counted on every day: the current value of items with no value history. */
  base: number
  /**
   * `[day, change in cents]`, ascending. One entry per day on which any item in
   * the group recorded a value, even when the changes cancel out, because each
   * of those days is a point on the chart.
   */
  days: [string, number][]
  /** `[date, cents spent on items acquired that date]`, ascending. */
  acquisitions: [string, number][]
}

/** An amount as whole cents. Not-a-number counts as 0. */
export function toCents(amount: unknown): number {
  const cents = Math.round(Number(amount) * 100)
  return Number.isFinite(cents) ? cents : 0
}

function fromCents(cents: number): number {
  return cents / 100
}

/** An aggregate while it is being filled: days and dates in maps, sorted when finished. */
interface OpenAggregate {
  items: number
  currentValue: number
  totalAcquisition: number
  base: number
  days: Map<string, number>
  acquisitions: Map<string, number>
}

function openAggregate(): OpenAggregate {
  return { items: 0, currentValue: 0, totalAcquisition: 0, base: 0, days: new Map(), acquisitions: new Map() }
}

function bump(map: Map<string, number>, key: string, cents: number): void {
  map.set(key, (map.get(key) ?? 0) + cents)
}

function sortedEntries(map: Map<string, number>): [string, number][] {
  const entries: [string, number][] = []
  map.forEach((cents, key) => entries.push([key, cents]))
  return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function closeAggregate(open: OpenAggregate): StatsAggregate {
  return {
    items: open.items,
    currentValue: open.currentValue,
    totalAcquisition: open.totalAcquisition,
    base: open.base,
    days: sortedEntries(open.days),
    acquisitions: sortedEntries(open.acquisitions),
  }
}

/**
 * Add one item to an aggregate.
 *
 * An item is worth its latest record on or before a day. One with no history
 * counts at its current value on every day. One whose history starts later
 * counts as 0 until then, unless that start is still in the future: from today
 * until its first record it counts at its current value.
 *
 * @param records the item's value history, oldest first (`groupValueRecordsByItem`)
 */
function addItem(
  open: OpenAggregate,
  item: BoxStatsItemRow,
  records: readonly ItemValueRecord[] | undefined,
  today: string
): void {
  open.items += 1
  open.currentValue += toCents(Number(item.current_value) || 0)
  open.totalAcquisition += item.acquisition_price != null ? toCents(item.acquisition_price) : 0
  if (item.acquisition_date) {
    bump(open.acquisitions, item.acquisition_date.slice(0, 10), toCents(Number(item.acquisition_price) || 0))
  }

  const fallback = toCents(item.current_value ?? 0)
  if (!records || records.length === 0) {
    open.base += fallback
    return
  }

  // Walk the records a day at a time: the last record of a day is the item's value that day.
  let previous = 0
  let first = true
  let index = 0
  while (index < records.length) {
    const day = records[index].recorded_at.slice(0, 10)
    let last = records[index].value
    index++
    while (index < records.length && records[index].recorded_at.slice(0, 10) === day) {
      last = records[index].value
      index++
    }
    const value = toCents(last)
    if (first && day > today) {
      bump(open.days, today, fallback)
      previous = fallback
    }
    bump(open.days, day, value - previous)
    previous = value
    first = false
  }
}

/** One aggregate for a list of items. */
export function aggregateItems(
  items: readonly BoxStatsItemRow[],
  recordsByItem: ReadonlyMap<string, readonly ItemValueRecord[]>,
  today: string
): StatsAggregate {
  const open = openAggregate()
  for (const item of items) addItem(open, item, recordsByItem.get(item.id), today)
  return closeAggregate(open)
}

/**
 * One aggregate per group of items, keyed by `groupOf(item)`. Used with the
 * item's box id to build the per-box aggregates of a stats snapshot.
 */
export function aggregateItemsBy<T extends BoxStatsItemRow>(
  items: readonly T[],
  recordsByItem: ReadonlyMap<string, readonly ItemValueRecord[]>,
  today: string,
  groupOf: (item: T) => string
): Record<string, StatsAggregate> {
  const open: Record<string, OpenAggregate> = {}
  for (const item of items) {
    const key = groupOf(item)
    addItem(open[key] ?? (open[key] = openAggregate()), item, recordsByItem.get(item.id), today)
  }
  const closed: Record<string, StatsAggregate> = {}
  Object.keys(open).forEach((key) => (closed[key] = closeAggregate(open[key])))
  return closed
}

/** Rows in an aggregate: what a snapshot's size is counted in. */
export function aggregateSize(aggregate: StatsAggregate): number {
  return aggregate.days.length + aggregate.acquisitions.length
}

/**
 * The value and acquisition series of a scope made of these aggregates (a box
 * and the boxes nested in it, or the whole collection).
 *
 * The value series has one point per day any item recorded a value, plus
 * today; the acquisition series one point per acquisition date, as a running
 * total. A scope with no items has no series at all.
 */
export function combineAggregates(aggregates: readonly StatsAggregate[], today: string): BoxStatsSeries {
  let items = 0
  let currentValue = 0
  let totalAcquisition = 0
  let base = 0
  const days = new Map<string, number>()
  const acquisitions = new Map<string, number>()
  for (const aggregate of aggregates) {
    items += aggregate.items
    currentValue += aggregate.currentValue
    totalAcquisition += aggregate.totalAcquisition
    base += aggregate.base
    for (const [day, cents] of aggregate.days) bump(days, day, cents)
    for (const [date, cents] of aggregate.acquisitions) bump(acquisitions, date, cents)
  }
  if (items === 0) {
    return { valueHistory: [], acquisitionHistory: [], currentValue: 0, totalAcquisition: 0 }
  }

  if (!days.has(today)) days.set(today, 0)
  let running = base
  const valueHistory: ValuePoint[] = sortedEntries(days).map(([date, cents]) => {
    running += cents
    return { date, value: fromCents(running) }
  })

  let cumulative = 0
  const acquisitionHistory: AcquisitionPoint[] = sortedEntries(acquisitions).map(([date, cents]) => {
    cumulative += cents
    return { date, cumulativeAcquisition: fromCents(cumulative) }
  })

  return {
    valueHistory,
    acquisitionHistory,
    currentValue: fromCents(currentValue),
    totalAcquisition: fromCents(totalAcquisition),
  }
}
