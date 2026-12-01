import neo4j from "neo4j-driver"
import { LOCK_OWNER, GraphUserMissingError, readRows, writeRows, type GraphRow } from "@/lib/graph/tx"
import { mapValuePoint, pgDate, pgTimestamp } from "@/lib/graph/mappers"
import type { BoxStatsItemRow, BoxStatsValueRecord } from "@/lib/stats/box-stats-series"
import type { ValueHistoryRow } from "./types"

/**
 * Owner stats and value history in neo4j mode. Every statement is anchored on
 * the acting user, including every box, item and value point a traversal
 * reaches: there is no RLS behind the graph, so these checks are the whole
 * protection. Writes are one auto-committed statement that takes the account
 * lock first and bumps `sharing_revision` only when something changed, as
 * `sharing_private.bump_item_content_revision` does for `value_history`.
 *
 * Ids reaching this module must already be validated UUIDs; they are
 * lower-cased here because the graph compares ids exactly.
 */

const lower = (id: string) => id.toLowerCase()

/** An item row as the stats loader reads it, with the box it sits in. */
export type GraphStatsItemRow = BoxStatsItemRow & { box_id: string | null }

/** Everything `loadBoxStatsSeries` needs for a list of box scopes, from one statement. */
export interface GraphBoxScopeRows {
  /** The requested ids that are the user's boxes. */
  roots: string[]
  /** Every box in the union of the requested subtrees, with its parent. */
  boxes: { id: string; parent_box_id: string | null }[]
  /** Collection items in those boxes, by id. */
  items: GraphStatsItemRow[]
  /** Their value history, by item then `recorded_at`, `id`. */
  records: BoxStatsValueRecord[]
}

/** A Neo4j number (float or 64-bit integer) as a JavaScript number; null stays null. */
function num(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (neo4j.isInt(value)) return (value as { toNumber(): number }).toNumber()
  return value as number
}

/*
 * How these reads are shaped, and why. Measured on a 150,000-item collection:
 *
 * - One row per box or item, never one `collect()` of everything. The server
 *   takes the same time either way, but the JavaScript driver needs about 40 s
 *   to decode a single record holding 150,000 maps, against about 2 s for the
 *   same data as 150,000 records.
 * - Timestamps and dates leave the database as numbers and strings. A
 *   `DateTime` value costs the driver several times more to decode than the
 *   two integers it is made of.
 * - Rows come back in no particular order and are put in id order here, which
 *   is the order the Supabase path reads them in.
 */

/** The item columns the stats read, with the item's value history oldest first (ties by id, as the Supabase path reads it). */
const STATS_ITEM_COLUMNS = `i.current_value AS current_value,
       toString(i.acquisition_date) AS acquisition_date,
       i.acquisition_price AS acquisition_price,
       COLLECT {
         MATCH (i)-[:HAS_VALUE]->(v:ValuePoint)
         RETURN [v.value, v.recorded_at.epochSeconds, v.recorded_at.nanosecond]
         ORDER BY v.recorded_at, v.id
       } AS records`

/** The same columns, empty, for the rows of a `UNION ALL` that are not items. */
const NO_ITEM_COLUMNS = `null AS current_value, null AS acquisition_date, null AS acquisition_price, null AS records`

/**
 * Epoch seconds and nanoseconds as PostgREST prints a `timestamptz`:
 * `2026-01-02T03:04:05.123456+00:00`, microseconds, trailing zeros dropped.
 * The same text `pgTimestamp` gives for the `DateTime` value.
 */
export function pgTimestampFromEpoch(epochSeconds: number, nanosecond: number): string {
  const utc = new Date(epochSeconds * 1000)
  const micros = Math.floor(nanosecond / 1000)
  let fraction = ""
  if (micros !== 0) {
    fraction = String(micros)
    while (fraction.length < 6) fraction = "0" + fraction
    fraction = "." + fraction.replace(/0+$/, "")
  }
  return `${utc.toISOString().slice(0, 19)}${fraction}+00:00`
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** One item row (id, box, the stats columns) as an item plus its value records. */
function readItemRow(row: GraphRow, boxId: string | null, items: GraphStatsItemRow[], pending: [string, unknown[][]][]): void {
  const id = row.id as string
  items.push({
    id,
    box_id: boxId,
    current_value: num(row.current_value),
    acquisition_date: pgDate(row.acquisition_date),
    acquisition_price: num(row.acquisition_price),
  })
  const records = (row.records as unknown[][] | null) ?? []
  if (records.length > 0) pending.push([id, records])
}

/** Items in id order, and their records in that same item order (each item's own records stay oldest first). */
function finishItems(
  items: GraphStatsItemRow[],
  pending: [string, unknown[][]][]
): { items: GraphStatsItemRow[]; records: BoxStatsValueRecord[] } {
  items.sort(byId)
  pending.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const records: BoxStatsValueRecord[] = []
  pending.forEach(([id, list]) => {
    list.forEach((entry) => {
      records.push({
        item_id: id,
        value: num(entry[0]) as number,
        recorded_at: pgTimestampFromEpoch(num(entry[1]) as number, num(entry[2]) as number),
      })
    })
  })
  return { items, records }
}

/**
 * The whole collection (`"root"` scope): every collection item the user owns,
 * boxed or not, by id, with its value history. One statement.
 */
export async function loadGraphRootStatsRows(
  userId: string
): Promise<{ items: GraphStatsItemRow[]; records: BoxStatsValueRecord[] }> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     WHERE i.user_id = $userId AND NOT i.is_wishlist
     RETURN i.id AS id,
       ${STATS_ITEM_COLUMNS}`,
    { userId },
    { timeoutMs: STATS_READ_TIMEOUT_MS }
  )
  const items: GraphStatsItemRow[] = []
  const pending: [string, unknown[][]][] = []
  rows.forEach((row) => readItemRow(row, null, items, pending))
  return finishItems(items, pending)
}

/**
 * How long a stats read may run on the server. A collection large enough to
 * pass it is far beyond what the dashboard can chart; failing is better than
 * holding a request, and a connection, open.
 */
export const STATS_READ_TIMEOUT_MS = 20_000

/** What `loadStatsSnapshot` needs: the user's whole box tree and every collection item with its value history. */
export interface GraphStatsSnapshotRows {
  /** The owner's `sharing_revision` as the statement saw it. */
  revision: string
  boxes: { id: string; parent_box_id: string | null }[]
  /** Collection items by id, each with the box it sits in (null at the root). */
  items: GraphStatsItemRow[]
  records: BoxStatsValueRecord[]
}

export type GraphStatsSnapshotResult =
  | { status: "ok"; rows: GraphStatsSnapshotRows }
  /** The caller already holds this revision: nothing was read. */
  | { status: "unchanged" }
  /** More than `maxRows` items plus value points: nothing was read. */
  | { status: "too-large" }

/**
 * The statement behind `loadGraphStatsSnapshotRows`. In order, and stopping as
 * early as it can:
 *
 * 1. the owner's revision, compared with `$have`: a caller that already holds
 *    it costs one indexed lookup;
 * 2. a count of the items and value points: a collection over `$maxRows` costs
 *    the count, not a full read;
 * 3. one row per box (`ref` is its parent) and one per item (`ref` is its box).
 *
 * The first row always carries the revision, the count and the outcome.
 */
export const GRAPH_STATS_SNAPSHOT_QUERY = `MATCH (owner:User {id: $userId})
     WITH owner, toString(coalesce(owner.sharing_revision, 0)) AS revision
     WITH owner, revision, ($have IS NOT NULL AND revision = $have) AS unchanged
     CALL (owner, unchanged) {
       UNWIND CASE WHEN unchanged THEN [] ELSE [1] END AS go
       MATCH (owner)-[:OWNS]->(i:Item)
       WHERE i.user_id = $userId AND NOT i.is_wishlist
       RETURN count(i) + sum(COUNT { (i)-[:HAS_VALUE]->(:ValuePoint) }) AS total
     }
     WITH owner, revision, unchanged, total, (NOT unchanged AND total <= $maxRows) AS reading
     CALL (owner, reading) {
       RETURN 'head' AS kind, null AS id, null AS ref, ${NO_ITEM_COLUMNS}
       UNION ALL
       UNWIND CASE WHEN reading THEN [1] ELSE [] END AS go
       MATCH (owner)-[:OWNS]->(b:Box)
       WHERE b.user_id = $userId
       OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box)
       WHERE parent.user_id = $userId
       RETURN 'box' AS kind, b.id AS id, parent.id AS ref, ${NO_ITEM_COLUMNS}
       UNION ALL
       UNWIND CASE WHEN reading THEN [1] ELSE [] END AS go
       MATCH (owner)-[:OWNS]->(i:Item)
       WHERE i.user_id = $userId AND NOT i.is_wishlist
       RETURN 'item' AS kind, i.id AS id,
         head(COLLECT { MATCH (i)-[:IN_BOX]->(home:Box) WHERE home.user_id = $userId RETURN home.id }) AS ref,
         ${STATS_ITEM_COLUMNS}
     }
     RETURN revision, unchanged, total, kind, id, ref, current_value, acquisition_date, acquisition_price, records`

/**
 * The whole collection for a stats snapshot: every box the user owns with its
 * parent, and every collection item (boxed or not, by id) with its box and its
 * value history. One statement.
 *
 * @param maxRows most items plus value points to read
 * @param haveRevision the revision the caller already holds, if any
 */
export async function loadGraphStatsSnapshotRows(
  userId: string,
  maxRows: number,
  haveRevision: string | null = null
): Promise<GraphStatsSnapshotResult> {
  const rows = await readRows(
    GRAPH_STATS_SNAPSHOT_QUERY,
    {
      userId,
      have: haveRevision,
      // The driver sends a whole JavaScript number as a float, which still compares with the count.
      maxRows: Number.isFinite(maxRows) ? maxRows : Number.MAX_SAFE_INTEGER,
    },
    { timeoutMs: STATS_READ_TIMEOUT_MS }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  if (rows[0].unchanged === true) return { status: "unchanged" }
  if ((num(rows[0].total) ?? 0) > maxRows) return { status: "too-large" }
  const boxes: GraphStatsSnapshotRows["boxes"] = []
  const items: GraphStatsItemRow[] = []
  const pending: [string, unknown[][]][] = []
  rows.forEach((row) => {
    if (row.kind === "box") boxes.push({ id: row.id as string, parent_box_id: (row.ref as string | null) ?? null })
    else if (row.kind === "item") readItemRow(row, (row.ref as string | null) ?? null, items, pending)
  })
  return { status: "ok", rows: { revision: rows[0].revision as string, boxes, ...finishItems(items, pending) } }
}

/**
 * The requested boxes that are the user's, every box nested under them, the
 * collection items in all of those boxes and their value history: one
 * statement for any number of scopes. A box nested under two requested boxes
 * (a box and its own descendant) is read once. One row per requested box that
 * is the user's, per box in scope (`ref` is its parent) and per item (`ref` is
 * its box).
 */
export async function loadGraphBoxScopeRows(userId: string, boxIds: readonly string[]): Promise<GraphBoxScopeRows> {
  const requested = Array.from(new Set(boxIds.map(lower)))
  if (requested.length === 0) return { roots: [], boxes: [], items: [], records: [] }
  const rows: GraphRow[] = await readRows(
    `MATCH (owner:User {id: $userId})
     OPTIONAL MATCH (owner)-[:OWNS]->(root:Box) WHERE root.id IN $boxIds AND root.user_id = $userId
     WITH owner, collect(DISTINCT root) AS roots
     CALL (roots) {
       UNWIND roots AS r
       MATCH (r)<-[:CHILD_OF]-*(b:Box)
       WHERE b.user_id = $userId
       RETURN collect(DISTINCT b) AS scoped
     }
     CALL (roots, scoped) {
       UNWIND roots AS r
       RETURN 'root' AS kind, r.id AS id, null AS ref, ${NO_ITEM_COLUMNS}
       UNION ALL
       UNWIND scoped AS b
       OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box)
       WHERE parent.user_id = $userId
       RETURN 'box' AS kind, b.id AS id, parent.id AS ref, ${NO_ITEM_COLUMNS}
       UNION ALL
       UNWIND scoped AS b
       MATCH (b)<-[:IN_BOX]-(i:Item)
       WHERE i.user_id = $userId AND NOT i.is_wishlist
       RETURN 'item' AS kind, i.id AS id, b.id AS ref,
         ${STATS_ITEM_COLUMNS}
     }
     RETURN kind, id, ref, current_value, acquisition_date, acquisition_price, records`,
    { userId, boxIds: requested },
    { timeoutMs: STATS_READ_TIMEOUT_MS }
  )
  const roots: string[] = []
  const boxes: GraphBoxScopeRows["boxes"] = []
  const items: GraphStatsItemRow[] = []
  const pending: [string, unknown[][]][] = []
  rows.forEach((row) => {
    if (row.kind === "root") roots.push(row.id as string)
    else if (row.kind === "box") boxes.push({ id: row.id as string, parent_box_id: (row.ref as string | null) ?? null })
    else if (row.kind === "item") readItemRow(row, (row.ref as string | null) ?? null, items, pending)
  })
  return { roots, boxes, ...finishItems(items, pending) }
}

/** One item's value history, oldest first (ties by id). Empty when the item is not the user's. */
export async function listGraphValueHistory(userId: string, itemId: string): Promise<ValueHistoryRow[]> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item {id: $itemId})-[:HAS_VALUE]->(v:ValuePoint)
     WHERE i.user_id = $userId
     RETURN v, i.id AS item_id
     ORDER BY v.recorded_at, v.id`,
    { userId, itemId: lower(itemId) }
  )
  return rows.map((row) => {
    const mapped = mapValuePoint(row.v, row.item_id as string)
    mapped.value = num(mapped.value)
    return mapped as unknown as ValueHistoryRow
  })
}

/**
 * Record a value for one of the user's items. `value` must already be rounded
 * to cents (`toStoredValue`); without `recordedAt` the point is dated now, as
 * the column default does. Returns false, changing nothing, when the item is
 * not the user's (Postgres rejects that insert under RLS).
 */
export async function addGraphValuePoint(
  userId: string,
  itemId: string,
  value: number,
  recordedAt: string | null
): Promise<boolean> {
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(i:Item {id: $itemId})
     WHERE i.user_id = $userId
     FOREACH (item IN CASE WHEN i IS NULL THEN [] ELSE [i] END |
       CREATE (item)-[:HAS_VALUE]->(:ValuePoint {
         id: randomUUID(),
         value: toFloat($value),
         recorded_at: CASE WHEN $recordedAt IS NULL THEN datetime() ELSE datetime($recordedAt) END
       })
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN i IS NOT NULL AS changed`,
    { userId, itemId: lower(itemId), value, recordedAt }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  return rows[0].changed === true
}

/**
 * Re-date one of the user's value points. Returns false, changing nothing,
 * when the point does not exist or belongs to someone else's item (the
 * Supabase update matches no row under RLS and bumps nothing).
 */
export async function updateGraphValuePointDate(userId: string, pointId: string, recordedAt: string): Promise<boolean> {
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(i:Item)-[:HAS_VALUE]->(v:ValuePoint {id: $pointId})
     WHERE i.user_id = $userId
     FOREACH (point IN CASE WHEN v IS NULL THEN [] ELSE [v] END |
       SET point.recorded_at = datetime($recordedAt),
           owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN v IS NOT NULL AS changed`,
    { userId, pointId: lower(pointId), recordedAt }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  return rows[0].changed === true
}

/** Delete one of the user's value points. Returns false, changing nothing, when it is not theirs. */
export async function deleteGraphValuePoint(userId: string, pointId: string): Promise<boolean> {
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(i:Item)-[:HAS_VALUE]->(v:ValuePoint {id: $pointId})
     WHERE i.user_id = $userId
     WITH owner, v, v IS NOT NULL AS changed
     FOREACH (_ IN CASE WHEN changed THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     DETACH DELETE v
     RETURN changed`,
    { userId, pointId: lower(pointId) }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  return rows[0].changed === true
}
