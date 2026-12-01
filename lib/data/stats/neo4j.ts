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

/** The item fields the stats read, plus its value history in the order the Supabase path reads it. */
const statsItemMap = (extra = "") => `{${extra}
  id: i.id,
  current_value: i.current_value,
  acquisition_date: i.acquisition_date,
  acquisition_price: i.acquisition_price,
  records: COLLECT {
    MATCH (i)-[:HAS_VALUE]->(v:ValuePoint)
    RETURN [v.value, v.recorded_at] ORDER BY v.recorded_at, v.id
  }
}`

function toItemsAndRecords(
  raw: Record<string, unknown>[],
  boxOf: (row: Record<string, unknown>) => string | null
): { items: GraphStatsItemRow[]; records: BoxStatsValueRecord[] } {
  const items: GraphStatsItemRow[] = []
  const records: BoxStatsValueRecord[] = []
  raw.forEach((row) => {
    const id = row.id as string
    items.push({
      id,
      box_id: boxOf(row),
      current_value: num(row.current_value),
      acquisition_date: pgDate(row.acquisition_date),
      acquisition_price: num(row.acquisition_price),
    })
    ;((row.records as unknown[][] | null) ?? []).forEach((pair) => {
      records.push({ item_id: id, value: num(pair[0]) as number, recorded_at: pgTimestamp(pair[1]) as string })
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
     WITH i ORDER BY i.id
     RETURN collect(${statsItemMap()}) AS items`,
    { userId }
  )
  const raw = (rows[0]?.items as Record<string, unknown>[] | undefined) ?? []
  return toItemsAndRecords(raw, () => null)
}

/**
 * The requested boxes that are the user's, every box nested under them, the
 * collection items in all of those boxes and their value history: one
 * statement for any number of scopes. A box nested under two requested boxes
 * (a box and its own descendant) is read once.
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
     CALL (scoped) {
       UNWIND scoped AS b
       OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box)
       WHERE parent.user_id = $userId
       RETURN collect({id: b.id, parent_box_id: parent.id}) AS boxes
     }
     CALL (scoped) {
       UNWIND scoped AS b
       MATCH (b)<-[:IN_BOX]-(i:Item)
       WHERE i.user_id = $userId AND NOT i.is_wishlist
       WITH b, i ORDER BY i.id
       RETURN collect(${statsItemMap("box_id: b.id,")}) AS items
     }
     RETURN [r IN roots | r.id] AS roots, boxes, items`,
    { userId, boxIds: requested }
  )
  if (rows.length === 0) return { roots: [], boxes: [], items: [], records: [] }
  const row = rows[0]
  const { items, records } = toItemsAndRecords(
    (row.items as Record<string, unknown>[]) ?? [],
    (item) => (item.box_id as string | null) ?? null
  )
  return {
    roots: (row.roots as string[]) ?? [],
    boxes: ((row.boxes as { id: string; parent_box_id: string | null }[]) ?? []).map((box) => ({
      id: box.id,
      parent_box_id: box.parent_box_id ?? null,
    })),
    items,
    records,
  }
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
