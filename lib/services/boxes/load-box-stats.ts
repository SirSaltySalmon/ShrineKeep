import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import {
  loadGraphBoxScopeRows,
  loadGraphRootStatsRows,
  loadGraphStatsSnapshotRows,
} from "@/lib/data/stats/neo4j"
import { isUuid } from "@/lib/data/stats/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import {
  buildBoxStats,
  groupValueRecordsByItem,
  statsToday,
  type BoxStatsItemRow,
  type BoxStatsSeries,
  type BoxStatsValueRecord,
  type ItemValueRecord,
} from "@/lib/stats/box-stats-series"
import {
  buildStatsSnapshot,
  collectSubtreeBoxIds,
  snapshotEntryCount,
  snapshotFromRpcRows,
  STATS_SNAPSHOT_MAX_ENTRIES,
  STATS_SNAPSHOT_MAX_PAGED_ROWS,
  STATS_SNAPSHOT_MAX_ROWS,
  type StatsSnapshot,
  type StatsSnapshotRpcRows,
} from "@/lib/stats/stats-snapshot"

export { collectSubtreeBoxIds }

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/** Rows per page. Supabase caps a response at 1000 rows by default. */
const PAGE_SIZE = 1000
/** Ids per `.in()` filter, so the request URL stays well under gateway limits (about 3.7 KB of uuids). */
const IN_CHUNK = 100
/** Chunked reads in flight at once. */
const CONCURRENCY = 4
/** Most rows one paged query may return. Far above any real collection: past it the read fails instead of running without bound. */
export const MAX_ROWS_PER_QUERY = 200_000

/** The scope that covers the whole collection, boxed or not. */
export const ROOT_STATS_SCOPE = "root"

/** The whole collection, or a list of box ids (each with the boxes nested under it). */
export type BoxStatsScope = typeof ROOT_STATS_SCOPE | readonly string[]

interface BoxTreeRow {
  id: string
  parent_box_id: string | null
}

type ItemRow = BoxStatsItemRow & { box_id: string | null }

const ITEM_COLUMNS = "id, box_id, current_value, acquisition_date, acquisition_price"

interface Page<T> {
  data: T[] | null
  error: unknown
  count: number | null
}

/** Pass to `select(columns, { count })`: an exact count on the first page only, where it is used. */
type PageCount = "exact" | undefined

/** A read that would pass its row limit. */
export class RowLimitError extends Error {
  constructor(limit: number) {
    super(`Box stats query is over the ${limit}-row limit`)
    this.name = "RowLimitError"
  }
}

/**
 * Read every row of a query, page by page. The first page reports the exact
 * total, so a server row cap smaller than `PAGE_SIZE` cannot cut the read short
 * unnoticed. Throws on any error rather than returning a partial set, because a
 * series built from half the history is a wrong chart, not a missing one.
 * Throws `RowLimitError` as soon as the total is known to pass `maxRows`.
 */
async function fetchAllRows<T>(
  fetchPage: (from: number, to: number, count: PageCount) => PromiseLike<Page<T>>,
  maxRows: number = MAX_ROWS_PER_QUERY
): Promise<T[]> {
  const rows: T[] = []
  let total: number | null = null
  for (;;) {
    const from = rows.length
    const { data, error, count } = await fetchPage(
      from,
      from + PAGE_SIZE - 1,
      from === 0 ? "exact" : undefined
    )
    if (error) throw error
    const page = data ?? []
    for (const row of page) rows.push(row)
    if (from === 0 && typeof count === "number") total = count
    if (Math.max(total ?? 0, rows.length) > maxRows) throw new RowLimitError(maxRows)
    if (page.length === 0) break
    if (total !== null ? rows.length >= total : page.length < PAGE_SIZE) break
  }
  return rows
}

/** Run `load` over `ids` in chunks of `IN_CHUNK`, a few chunks at a time, and flatten. A failed chunk stops the rest from starting. */
async function loadInChunks<T>(
  ids: readonly string[],
  load: (chunk: string[]) => Promise<T[]>
): Promise<T[]> {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK) chunks.push(ids.slice(i, i + IN_CHUNK))
  const results: T[][] = chunks.map(() => [])
  let next = 0
  const worker = async () => {
    while (next < chunks.length) {
      const index = next++
      try {
        results[index] = await load(chunks[index])
      } catch (error) {
        next = chunks.length
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker))
  const flat: T[] = []
  for (const rows of results) for (const row of rows) flat.push(row)
  return flat
}

/**
 * Value history of `items`, oldest first within each chunk of items. Reached
 * only through ids the caller already filtered by user. Throws `RowLimitError`
 * once more than `maxRows` records have been read in total.
 */
async function loadValueRecordRows(
  supabase: Supabase,
  items: readonly ItemRow[],
  maxRows: number = Infinity
): Promise<BoxStatsValueRecord[]> {
  let read = 0
  return loadInChunks<BoxStatsValueRecord>(
    items.map((item) => item.id),
    async (chunk) => {
      const rows = await fetchAllRows<BoxStatsValueRecord>(
        (from, to, count) =>
          supabase
            .from("value_history")
            .select("item_id, value, recorded_at", { count })
            .in("item_id", chunk)
            .order("recorded_at", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to),
        Math.min(MAX_ROWS_PER_QUERY, maxRows)
      )
      read += rows.length
      if (read > maxRows) throw new RowLimitError(maxRows)
      return rows
    }
  )
}

/** Value history of `items`, grouped by item. */
async function loadValueRecords(
  supabase: Supabase,
  items: readonly ItemRow[]
): Promise<Map<string, ItemValueRecord[]>> {
  return groupValueRecordsByItem(await loadValueRecordRows(supabase, items))
}

export interface LoadBoxStatsSeriesOptions {
  /** Defaults to today (UTC). */
  today?: string
}

/**
 * The owner's stats, all time: the one loader behind the stats route and the
 * box-card sparklines, so the two cannot disagree.
 *
 * Returns a series per scope asked for. `"root"` is the whole collection,
 * including items in no box, under the key `"root"`. A list of box ids gives
 * each box's series (its own items and those of every box nested under it)
 * under its id, in a fixed number of reads whatever the number of boxes: the
 * owner's box tree, then the collection items of every box in scope, then
 * those items' value history.
 *
 * Owner-only: every read is filtered by `userId` on top of RLS (value history
 * is reached only through item ids already filtered that way). Ids that are not
 * the user's boxes are left out of the result without saying why.
 *
 * Throws when a read fails or passes `MAX_ROWS_PER_QUERY`.
 */
export async function loadBoxStatsSeries(
  supabase: Supabase,
  userId: string,
  scope: BoxStatsScope,
  options: LoadBoxStatsSeriesOptions = {}
): Promise<Map<string, BoxStatsSeries>> {
  const today = options.today ?? statsToday()
  if (getDataBackend() === "neo4j") return loadGraphBoxStatsSeries(userId, scope, today)
  const series = new Map<string, BoxStatsSeries>()

  if (scope === ROOT_STATS_SCOPE) {
    const items = await fetchAllRows<ItemRow>((from, to, count) =>
      supabase
        .from("items")
        .select(ITEM_COLUMNS, { count })
        .eq("user_id", userId)
        .eq("is_wishlist", false)
        .order("id", { ascending: true })
        .range(from, to)
    )
    const recordsByItem = await loadValueRecords(supabase, items)
    series.set(ROOT_STATS_SCOPE, buildBoxStats(items, recordsByItem, today))
    return series
  }

  const requested = Array.from(new Set(scope))
  if (requested.length === 0) return series

  const tree = await fetchAllRows<BoxTreeRow>((from, to, count) =>
    supabase
      .from("boxes")
      .select("id, parent_box_id", { count })
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(from, to)
  )

  const owned = new Set<string>()
  const childrenByParent = new Map<string, string[]>()
  for (const box of tree) {
    owned.add(box.id)
    if (!box.parent_box_id) continue
    const siblings = childrenByParent.get(box.parent_box_id)
    if (siblings) siblings.push(box.id)
    else childrenByParent.set(box.parent_box_id, [box.id])
  }

  const roots = requested.filter((id) => owned.has(id))
  if (roots.length === 0) return series

  const subtreeByRoot = new Map<string, string[]>()
  const boxesInScope = new Set<string>()
  for (const root of roots) {
    const subtree = collectSubtreeBoxIds(childrenByParent, root)
    subtreeByRoot.set(root, subtree)
    for (const id of subtree) boxesInScope.add(id)
  }

  const items = await loadInChunks<ItemRow>(Array.from(boxesInScope), (chunk) =>
    fetchAllRows<ItemRow>((from, to, count) =>
      supabase
        .from("items")
        .select(ITEM_COLUMNS, { count })
        .eq("user_id", userId)
        .eq("is_wishlist", false)
        .in("box_id", chunk)
        .order("id", { ascending: true })
        .range(from, to)
    )
  )

  const itemsByBox = new Map<string, ItemRow[]>()
  for (const item of items) {
    if (!item.box_id) continue
    const list = itemsByBox.get(item.box_id)
    if (list) list.push(item)
    else itemsByBox.set(item.box_id, [item])
  }

  const recordsByItem = await loadValueRecords(supabase, items)

  for (const root of roots) {
    const scoped: ItemRow[] = []
    for (const boxId of subtreeByRoot.get(root) ?? []) {
      for (const item of itemsByBox.get(boxId) ?? []) scoped.push(item)
    }
    series.set(root, buildBoxStats(scoped, recordsByItem, today))
  }
  return series
}

function assertWithinRowLimit(count: number): void {
  if (count > MAX_ROWS_PER_QUERY) throw new RowLimitError(MAX_ROWS_PER_QUERY)
}

export interface LoadStatsSnapshotOptions {
  /** Defaults to today (UTC). */
  today?: string
  /**
   * Most source rows (items plus value records) to build the snapshot from.
   * Defaults to `STATS_SNAPSHOT_MAX_ROWS`, or `STATS_SNAPSHOT_MAX_PAGED_ROWS`
   * when the rows have to be paged through PostgREST.
   */
  maxRows?: number
  /** The revision the caller already holds. When it is still current, nothing is read. */
  haveRevision?: string | null
  /** Supabase only. False skips the `stats_snapshot` SQL function and pages the rows, as a project without it does. */
  rpc?: boolean
}

export type LoadStatsSnapshotResult =
  | { status: "ok"; snapshot: StatsSnapshot }
  /** The caller's revision is still current. */
  | { status: "unchanged" }
  /** Too much to build or to send; the caller keeps to `loadBoxStatsSeries`. */
  | { status: "too-large" }

/** PostgREST and Postgres codes for "there is no such function": the migration has not been applied. */
function isMissingFunction(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "PGRST202" || code === "42883"
}

function withinEntryLimit(snapshot: StatsSnapshot): LoadStatsSnapshotResult {
  return snapshotEntryCount(snapshot) > STATS_SNAPSHOT_MAX_ENTRIES
    ? { status: "too-large" }
    : { status: "ok", snapshot }
}

/** The owner's `sharing_revision`, or null when it cannot be read. Never throws: the revision only saves work. */
async function loadSupabaseRevision(supabase: Supabase, userId: string): Promise<string | null> {
  try {
    const { data, error } = await supabase.from("users").select("sharing_revision").eq("id", userId)
    const value = error ? null : (data as { sharing_revision?: unknown }[] | null)?.[0]?.sharing_revision
    return value === null || value === undefined ? null : String(value)
  } catch {
    return null
  }
}

/**
 * Everything the owner's stats are computed from, in one load: the box tree
 * and each box's daily value changes (`lib/stats/stats-snapshot.ts`). The
 * dashboard reads this once and derives the whole collection, each box and
 * each sparkline from it, instead of asking again for every box.
 *
 * Three ways to read it, all giving the same snapshot:
 * - Supabase: the `stats_snapshot` SQL function groups the changes in the
 *   database, in one round trip;
 * - Supabase without that function (migration not applied): the rows are paged
 *   through PostgREST and folded here, under a much lower row limit;
 * - Neo4j: one statement streams a row per box and item, folded here.
 *
 * `haveRevision` lets a caller that already holds a snapshot ask only whether
 * it is still current. The check and the read are one statement where the
 * store allows it, and otherwise the revision is read first, so a write that
 * lands in between can only make the snapshot look older than it is.
 *
 * Owner-only, like `loadBoxStatsSeries`: every read is filtered by `userId`.
 * Throws when a read fails.
 */
export async function loadStatsSnapshot(
  supabase: Supabase,
  userId: string,
  options: LoadStatsSnapshotOptions = {}
): Promise<LoadStatsSnapshotResult> {
  const today = options.today ?? statsToday()
  const have = options.haveRevision ?? null

  if (getDataBackend() === "neo4j") {
    await ensureGraphUser(userId)
    const result = await loadGraphStatsSnapshotRows(userId, options.maxRows ?? STATS_SNAPSHOT_MAX_ROWS, have)
    if (result.status !== "ok") return result
    const { rows } = result
    return withinEntryLimit(buildStatsSnapshot(rows.boxes, rows.items, rows.records, today, rows.revision))
  }

  const rpc = (supabase as unknown as { rpc?: unknown }).rpc
  if (options.rpc !== false && typeof rpc === "function") {
    const { data, error } = await (
      supabase as unknown as {
        rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>
      }
    ).rpc("stats_snapshot", {
      p_today: today,
      p_max_rows: Math.min(options.maxRows ?? STATS_SNAPSHOT_MAX_ROWS, 2_000_000_000),
      p_have_revision: have,
    })
    if (!error) {
      const answer = (data ?? {}) as Partial<StatsSnapshotRpcRows> & { unchanged?: boolean; too_large?: boolean }
      if (answer.unchanged) return { status: "unchanged" }
      if (answer.too_large) return { status: "too-large" }
      return withinEntryLimit(snapshotFromRpcRows(answer as StatsSnapshotRpcRows, today))
    }
    if (!isMissingFunction(error)) throw error
  }

  const revision = await loadSupabaseRevision(supabase, userId)
  if (have !== null && revision === have) return { status: "unchanged" }

  const maxRows = options.maxRows ?? STATS_SNAPSHOT_MAX_PAGED_ROWS
  try {
    const [tree, items] = await Promise.all([
      fetchAllRows<BoxTreeRow>((from, to, count) =>
        supabase
          .from("boxes")
          .select("id, parent_box_id", { count })
          .eq("user_id", userId)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllRows<ItemRow>(
        (from, to, count) =>
          supabase
            .from("items")
            .select(ITEM_COLUMNS, { count })
            .eq("user_id", userId)
            .eq("is_wishlist", false)
            .order("id", { ascending: true })
            .range(from, to),
        Math.min(MAX_ROWS_PER_QUERY, maxRows)
      ),
    ])
    const records = await loadValueRecordRows(supabase, items, maxRows - items.length)
    return withinEntryLimit(buildStatsSnapshot(tree, items, records, today, revision))
  } catch (error) {
    if (error instanceof RowLimitError) return { status: "too-large" }
    throw error
  }
}

/**
 * `loadBoxStatsSeries` in neo4j mode: the same scopes, rows and ordering as
 * the Supabase path, read in one statement anchored on the user, then the same
 * `buildBoxStats`. Items are fed in the order the Supabase path feeds them (by
 * id for the whole collection; by subtree box, parents first, then id, for a
 * box) so the floating-point sums come out identical.
 */
async function loadGraphBoxStatsSeries(
  userId: string,
  scope: BoxStatsScope,
  today: string
): Promise<Map<string, BoxStatsSeries>> {
  await ensureGraphUser(userId)
  const series = new Map<string, BoxStatsSeries>()

  if (scope === ROOT_STATS_SCOPE) {
    const { items, records } = await loadGraphRootStatsRows(userId)
    // As on the Supabase path, where the limit is per paged query: the items are one query,
    // the value history many small ones, so only the items can pass it.
    assertWithinRowLimit(items.length)
    series.set(ROOT_STATS_SCOPE, buildBoxStats(items, groupValueRecordsByItem(records), today))
    return series
  }

  // As on the Supabase path, requested ids are matched against the owned (lower-case) box ids as given:
  // an id in another case is left out. Only lower-case uuids can match, so that is all the query is sent.
  const requested = Array.from(new Set(scope))
  const candidates = requested.filter((id) => isUuid(id) && id === id.toLowerCase())
  if (candidates.length === 0) return series

  const rows = await loadGraphBoxScopeRows(userId, candidates)
  assertWithinRowLimit(rows.boxes.length)
  assertWithinRowLimit(rows.items.length)

  const owned = new Set<string>(rows.roots)
  const roots = requested.filter((id) => owned.has(id))
  if (roots.length === 0) return series

  // Children in id order, as the Supabase path builds them from the id-ordered box tree.
  const boxes = rows.boxes.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const childrenByParent = new Map<string, string[]>()
  for (const box of boxes) {
    if (!box.parent_box_id) continue
    const siblings = childrenByParent.get(box.parent_box_id)
    if (siblings) siblings.push(box.id)
    else childrenByParent.set(box.parent_box_id, [box.id])
  }

  const itemsByBox = new Map<string, ItemRow[]>()
  for (const item of rows.items) {
    if (!item.box_id) continue
    const list = itemsByBox.get(item.box_id)
    if (list) list.push(item)
    else itemsByBox.set(item.box_id, [item])
  }

  const recordsByItem = groupValueRecordsByItem(rows.records)
  for (const root of roots) {
    const scoped: ItemRow[] = []
    for (const boxId of collectSubtreeBoxIds(childrenByParent, root)) {
      for (const item of itemsByBox.get(boxId) ?? []) scoped.push(item)
    }
    series.set(root, buildBoxStats(scoped, recordsByItem, today))
  }
  return series
}
