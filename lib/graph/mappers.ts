import neo4j from "neo4j-driver"
import type { GraphRow } from "./tx"

/**
 * Turn graph values into the exact shapes PostgREST returns for the same
 * rows, so callers and tests cannot tell the two backends apart.
 *
 * Conventions (see docs/neo4j-graph-model.md):
 * - node properties are named like the SQL columns;
 * - foreign keys are relationships, returned by the query as extra columns
 *   (`parent_box_id`, `box_id`, `wishlist_target_box_id`, `item_id`);
 * - timestamps are native `datetime`, dates native `date`; write them with
 *   `datetime($iso)` / `date($ymd)` and read them through the helpers here.
 */

type TemporalParts = {
  year: number
  month: number
  day: number
  hour?: number
  minute?: number
  second?: number
  nanosecond?: number
  timeZoneOffsetSeconds?: number
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0")
}

/** A Neo4j `datetime` as Postgres prints a `timestamptz` in JSON: `2026-09-07T04:52:00.123456+00:00`, always UTC, microseconds, trailing zeros dropped. */
export function pgTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string") return value
  if (!neo4j.isDateTime(value) && !neo4j.isLocalDateTime(value)) {
    throw new Error("pgTimestamp: not a datetime value")
  }
  const parts = value as unknown as TemporalParts
  const offsetSeconds = parts.timeZoneOffsetSeconds ?? 0
  const utc = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0) -
      offsetSeconds * 1000
  )
  const micros = Math.floor((parts.nanosecond ?? 0) / 1000)
  const fraction = micros === 0 ? "" : "." + pad(micros, 6).replace(/0+$/, "")
  return `${utc.toISOString().slice(0, 19)}${fraction}+00:00`
}

/** A Neo4j `date` as `YYYY-MM-DD`. */
export function pgDate(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string") return value
  if (!neo4j.isDate(value)) throw new Error("pgDate: not a date value")
  const parts = value as unknown as TemporalParts
  return `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`
}

/** Properties that exist only for the graph implementation and never leave it. */
const INTERNAL_PROPERTIES = new Set(["lock_nonce"])

/** A node (or its property map) as a plain object with temporals converted and internal properties removed. */
export function plainProperties(node: unknown): Record<string, unknown> {
  if (node === null || node === undefined) return {}
  const source =
    typeof node === "object" && "properties" in (node as object)
      ? ((node as { properties: Record<string, unknown> }).properties ?? {})
      : (node as Record<string, unknown>)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    if (INTERNAL_PROPERTIES.has(key)) continue
    const value = source[key]
    if (neo4j.isDate(value)) out[key] = pgDate(value)
    else if (neo4j.isDateTime(value) || neo4j.isLocalDateTime(value)) out[key] = pgTimestamp(value)
    else out[key] = value
  }
  return out
}

/** Neo4j does not store null properties; PostgREST returns every column. Fill the gaps. */
function withNulls(row: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  for (const column of columns) if (!(column in row)) row[column] = null
  return row
}

const BOX_NULLABLE = ["description", "position"] as const
const ITEM_NULLABLE = [
  "description",
  "thumbnail_url",
  "current_value",
  "acquisition_date",
  "acquisition_price",
  "expected_price",
  "position",
  "wishlist_detached_visibility",
] as const
const PHOTO_NULLABLE = ["storage_path", "asset_id"] as const

/** A `boxes` row. `parentBoxId` comes from `(b)-[:CHILD_OF]->(parent)`. */
export function mapBox(node: unknown, parentBoxId: unknown): Record<string, unknown> {
  const row = withNulls(plainProperties(node), BOX_NULLABLE)
  row.parent_box_id = (parentBoxId as string | null | undefined) ?? null
  return row
}

/** A `tags` row. */
export function mapTag(node: unknown): Record<string, unknown> {
  return plainProperties(node)
}

/** A `photos` row. */
export function mapPhoto(node: unknown, itemId: string): Record<string, unknown> {
  const row = withNulls(plainProperties(node), PHOTO_NULLABLE)
  row.item_id = itemId
  return row
}

/** A `value_history` row. */
export function mapValuePoint(node: unknown, itemId: string): Record<string, unknown> {
  const row = plainProperties(node)
  row.item_id = itemId
  return row
}

/** An `items` row without embeds. `boxId` / `wishlistTargetBoxId` come from `IN_BOX` / `WISHLIST_FOR`. */
export function mapItem(node: unknown, boxId: unknown, wishlistTargetBoxId: unknown): Record<string, unknown> {
  const row = withNulls(plainProperties(node), ITEM_NULLABLE)
  row.box_id = (boxId as string | null | undefined) ?? null
  row.wishlist_target_box_id = (wishlistTargetBoxId as string | null | undefined) ?? null
  return row
}

/**
 * Append to a query that has an item bound to `i` to return it with its box
 * ids, photos and tags: the graph equivalent of
 * `select("*, photos (*), item_tags ( tag:tags (*) )")`.
 */
export const ITEM_WITH_EMBEDS_RETURN = `
  OPTIONAL MATCH (i)-[:IN_BOX]->(item_box:Box)
  OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(item_wishlist_box:Box)
  RETURN i,
    item_box.id AS box_id,
    item_wishlist_box.id AS wishlist_target_box_id,
    COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id } AS photos,
    COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) RETURN t ORDER BY t.name, t.id } AS tags`

/**
 * A row produced by `ITEM_WITH_EMBEDS_RETURN` in the shape PostgREST gives for
 * the embedded select, so `normalizeItem` from `lib/utils` works unchanged.
 * Embedded arrays have no guaranteed order on either backend; sort before comparing.
 */
export function mapItemWithEmbeds(row: GraphRow): Record<string, unknown> {
  const item = mapItem(row.i, row.box_id, row.wishlist_target_box_id)
  const itemId = item.id as string
  item.photos = ((row.photos as unknown[] | null) ?? []).map((photo) => mapPhoto(photo, itemId))
  item.item_tags = ((row.tags as unknown[] | null) ?? []).map((tag) => ({ tag: mapTag(tag) }))
  return item
}
