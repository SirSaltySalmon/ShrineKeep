import { buildBoxSparkline, BOX_SPARKLINE_MAX_POINTS, type BoxSparklineSeries } from "@/lib/stats/box-sparkline"
import {
  groupValueRecordsByItem,
  type BoxStatsItemRow,
  type BoxStatsSeries,
  type BoxStatsValueRecord,
} from "@/lib/stats/box-stats-series"
import { aggregateItemsBy, aggregateSize, combineAggregates, type StatsAggregate } from "@/lib/stats/stats-aggregate"

/**
 * The stats snapshot: everything the owner's stats figures are computed from,
 * loaded once.
 *
 * It holds the box tree and, for each box, the daily changes of that box's own
 * items (`StatsAggregate`), not the items or their value history. The
 * dashboard reads one snapshot (`GET /api/boxes/stats-snapshot`) and adds up
 * the boxes of any scope in the browser, so opening a box asks the server for
 * nothing. Its size follows the number of boxes and the days they changed on,
 * not the number of items.
 *
 * Pure and dependency-free: the loader, the hooks and the benchmark share it.
 * Sums are in whole cents, so a scope gives the same figures here as from
 * `loadBoxStatsSeries`, whatever order the items are added in.
 */

/** The scope that covers the whole collection, boxed or not. */
export const STATS_SNAPSHOT_ROOT = "root"

/** The key, in `StatsSnapshot.aggregates`, of the items that sit in no box. */
export const STATS_SNAPSHOT_LOOSE = ""

/**
 * Most source rows (collection items plus value records) a snapshot is built
 * from. Past it the server refuses, to bound its own work, and the dashboard
 * falls back to the per-box routes.
 */
export const STATS_SNAPSHOT_MAX_ROWS = 1_000_000

/**
 * The same limit when the rows have to be paged through PostgREST (a Supabase
 * project without the `stats_snapshot` function): there every thousand rows is
 * a round trip, so the bound is much lower.
 */
export const STATS_SNAPSHOT_MAX_PAGED_ROWS = 50_000

/** Most rows (days plus acquisition dates, over all boxes) a snapshot may carry to the browser. */
export const STATS_SNAPSHOT_MAX_ENTRIES = 200_000

export interface StatsSnapshotBox {
  id: string
  parent_box_id: string | null
}

export interface StatsSnapshot {
  /** The day the aggregates were built for (`statsToday()` on the server): the last point of every series. */
  today: string
  /**
   * The owner's `sharing_revision` when the snapshot was read, or null when it
   * is not known. Every change to boxes, items or value history raises it, so
   * sending it back lets the server answer "unchanged" without reading again.
   */
  revision: string | null
  /** Every box the user owns, by id. */
  boxes: StatsSnapshotBox[]
  /**
   * Daily changes of each box's own collection items, by box id
   * (`STATS_SNAPSHOT_LOOSE` for items in no box). A box holding no collection
   * items has no entry.
   */
  aggregates: Record<string, StatsAggregate>
}

/** What `GET /api/boxes/stats-snapshot` returns. */
export type StatsSnapshotResponse = { snapshot: StatsSnapshot } | { tooLarge: true } | { unchanged: true }

/** `rootId` and every box nested under it, parents before children. Safe against cycles. */
export function collectSubtreeBoxIds(
  childrenByParent: ReadonlyMap<string, readonly string[]>,
  rootId: string
): string[] {
  const seen = new Set<string>([rootId])
  const ordered = [rootId]
  for (let i = 0; i < ordered.length; i++) {
    for (const child of childrenByParent.get(ordered[i]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      ordered.push(child)
    }
  }
  return ordered
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function sortedBoxes(boxes: readonly StatsSnapshotBox[]): StatsSnapshotBox[] {
  return boxes.map((box) => ({ id: box.id, parent_box_id: box.parent_box_id ?? null })).sort(byId)
}

/** Rows a snapshot carries: what `STATS_SNAPSHOT_MAX_ENTRIES` limits. */
export function snapshotEntryCount(snapshot: StatsSnapshot): number {
  let entries = 0
  Object.keys(snapshot.aggregates).forEach((key) => (entries += aggregateSize(snapshot.aggregates[key])))
  return entries
}

/** A snapshot from loaded rows: the items are folded into one aggregate per box. */
export function buildStatsSnapshot(
  boxes: readonly StatsSnapshotBox[],
  items: readonly (BoxStatsItemRow & { box_id: string | null })[],
  records: readonly BoxStatsValueRecord[],
  today: string,
  revision: string | null
): StatsSnapshot {
  return {
    today,
    revision,
    boxes: sortedBoxes(boxes),
    aggregates: aggregateItemsBy(
      items,
      groupValueRecordsByItem(records),
      today,
      (item) => item.box_id ?? STATS_SNAPSHOT_LOOSE
    ),
  }
}

/**
 * What the `stats_snapshot` SQL function returns for a collection it read:
 * the same aggregates, grouped in the database. Per box id
 * (`STATS_SNAPSHOT_LOOSE` for items in no box):
 * `[items, current value, acquisition total, base, days, acquisitions]`,
 * amounts in whole cents, `days` and `acquisitions` ascending.
 */
export interface StatsSnapshotRpcRows {
  revision: string | null
  boxes: StatsSnapshotBox[]
  aggregates: Record<string, [number, number, number, number, [string, number][], [string, number][]]>
}

/** A snapshot from the answer of the `stats_snapshot` SQL function. */
export function snapshotFromRpcRows(rows: StatsSnapshotRpcRows, today: string): StatsSnapshot {
  const aggregates: Record<string, StatsAggregate> = {}
  const source = rows.aggregates ?? {}
  Object.keys(source).forEach((key) => {
    const [items, currentValue, totalAcquisition, base, days, acquisitions] = source[key]
    aggregates[key] = {
      items: Number(items),
      currentValue: Number(currentValue),
      totalAcquisition: Number(totalAcquisition),
      base: Number(base),
      days: days ?? [],
      acquisitions: acquisitions ?? [],
    }
  })
  return { today, revision: rows.revision ?? null, boxes: sortedBoxes(rows.boxes ?? []), aggregates }
}

/** A snapshot arranged for lookups, with the series already worked out kept for reuse. */
export interface StatsSnapshotIndex {
  today: string
  owned: ReadonlySet<string>
  childrenByParent: ReadonlyMap<string, readonly string[]>
  aggregates: Readonly<Record<string, StatsAggregate>>
  /** Series by scope. A box the user does not own is remembered as null. */
  series: Map<string, BoxStatsSeries | null>
}

const indexes = new WeakMap<StatsSnapshot, StatsSnapshotIndex>()

/** Index a snapshot. The same snapshot object always gives the same index, so its series are computed once. */
export function indexStatsSnapshot(snapshot: StatsSnapshot): StatsSnapshotIndex {
  const existing = indexes.get(snapshot)
  if (existing) return existing

  const owned = new Set<string>()
  const childrenByParent = new Map<string, string[]>()
  for (const box of snapshot.boxes) {
    owned.add(box.id)
    if (!box.parent_box_id) continue
    const siblings = childrenByParent.get(box.parent_box_id)
    if (siblings) siblings.push(box.id)
    else childrenByParent.set(box.parent_box_id, [box.id])
  }

  const index: StatsSnapshotIndex = {
    today: snapshot.today,
    owned,
    childrenByParent,
    aggregates: snapshot.aggregates ?? {},
    series: new Map(),
  }
  indexes.set(snapshot, index)
  return index
}

/**
 * The all-time series of one scope: `"root"` for the whole collection, or a
 * box id for that box and every box nested under it. Null for a box the
 * snapshot does not hold (not the user's, or created after it was read).
 */
export function snapshotScopeStats(index: StatsSnapshotIndex, scope: string): BoxStatsSeries | null {
  const cached = index.series.get(scope)
  if (cached !== undefined) return cached

  let stats: BoxStatsSeries | null = null
  if (scope === STATS_SNAPSHOT_ROOT) {
    // Every aggregate, including those of items whose box is not one of the user's boxes.
    const all = Object.keys(index.aggregates).map((key) => index.aggregates[key])
    stats = combineAggregates(all, index.today)
  } else if (index.owned.has(scope)) {
    const scoped: StatsAggregate[] = []
    for (const boxId of collectSubtreeBoxIds(index.childrenByParent, scope)) {
      const aggregate = index.aggregates[boxId]
      if (aggregate) scoped.push(aggregate)
    }
    stats = combineAggregates(scoped, index.today)
  }
  index.series.set(scope, stats)
  return stats
}

/** Sparklines for the boxes asked for, keyed by id. Boxes the snapshot does not hold are left out. */
export function snapshotSparklines(
  index: StatsSnapshotIndex,
  boxIds: readonly string[],
  maxPoints: number = BOX_SPARKLINE_MAX_POINTS
): Record<string, BoxSparklineSeries> {
  const sparklines: Record<string, BoxSparklineSeries> = {}
  for (const boxId of boxIds) {
    const stats = snapshotScopeStats(index, boxId)
    if (stats) sparklines[boxId] = buildBoxSparkline(stats, maxPoints)
  }
  return sparklines
}
