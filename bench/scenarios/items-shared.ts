/**
 * Helpers shared by the items-* and stats-* scenarios. Not a scenario: the
 * default export is an empty list so the runner loads nothing from this file.
 */
import { mapItemWithEmbeds, pgDate, pgTimestamp } from "../../lib/graph/mappers"
import type { GraphRow } from "../../lib/graph/tx"
import {
  buildBoxStats,
  groupValueRecordsByItem,
  type BoxStatsSeries,
  type BoxStatsValueRecord,
} from "../../lib/stats/box-stats-series"
import type { Tag } from "../../lib/types"
import { normalizeItem } from "../../lib/utils"
import type { BenchContext } from "../lib/scenario"

/** PostgREST `db-max-rows` in bench/docker-compose.yml, and the hosted Supabase default. */
export const POSTGREST_MAX_ROWS = 1000

/** The embedded select the dashboard grid, the dashboard root and the search page use. */
export const ITEM_EMBED_SELECT = `
  *,
  photos (*),
  item_tags (
    tag:tags (*)
  )
`

/**
 * One item with its photos and tags, as one JSON object per row, the way
 * PostgREST builds the embedded select. Needs the item aliased `i`.
 */
export const SQL_ITEM_WITH_EMBEDS = `
  to_jsonb(i) || jsonb_build_object(
    'photos', coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.uploaded_at, p.id) FROM public.photos p WHERE p.item_id = i.id), '[]'::jsonb),
    'item_tags', coalesce((SELECT jsonb_agg(jsonb_build_object('tag', to_jsonb(t)) ORDER BY t.name, t.id)
                           FROM public.item_tags it JOIN public.tags t ON t.id = it.tag_id WHERE it.item_id = i.id), '[]'::jsonb)
  )`

/**
 * Graph equivalent of one embedded item inside a `COLLECT {}` or a map: needs
 * the item bound to `i`. Produces what `mapItemWithEmbeds` reads.
 */
export const CYPHER_ITEM_MAP = `{
    i: i,
    box_id: head(COLLECT { MATCH (i)-[:IN_BOX]->(b:Box) RETURN b.id }),
    wishlist_target_box_id: head(COLLECT { MATCH (i)-[:WISHLIST_FOR]->(b:Box) RETURN b.id }),
    photos: COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id },
    tags: COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) RETURN t ORDER BY t.name, t.id }
  }`

export type LoadedItem = Record<string, unknown> & { id: string; tags: Tag[]; photos?: { id: string }[] }

/** Rows of `SELECT <SQL_ITEM_WITH_EMBEDS> AS item` as the app's `Item`. */
export function itemsFromSql(rows: { item: Record<string, unknown> }[]): LoadedItem[] {
  return rows.map((row) => normalizeItem(row.item) as unknown as LoadedItem)
}

/** Graph maps from `CYPHER_ITEM_MAP` (or rows of `ITEM_WITH_EMBEDS_RETURN`) as the app's `Item`. */
export function itemsFromGraph(rows: unknown[]): LoadedItem[] {
  return rows.map((row) => normalizeItem(mapItemWithEmbeds(row as GraphRow)) as unknown as LoadedItem)
}

/** Money as cents, so Postgres numerics and graph floats compare equal. */
export function cents(value: unknown): number | null {
  if (value === null || value === undefined) return null
  return Math.round(Number(value) * 100)
}

/** What must match for a list of items: ids, placement, money, and the embedded photo and tag ids. Order-free. */
export function itemFingerprint(items: readonly LoadedItem[]): unknown[] {
  return items
    .map((item) => ({
      id: item.id,
      box_id: (item.box_id as string | null) ?? null,
      wishlist_target_box_id: (item.wishlist_target_box_id as string | null) ?? null,
      is_wishlist: item.is_wishlist,
      name: item.name,
      description: (item.description as string | null) ?? null,
      thumbnail_url: (item.thumbnail_url as string | null) ?? null,
      position: item.position,
      current_value: cents(item.current_value),
      acquisition_price: cents(item.acquisition_price),
      acquisition_date: (item.acquisition_date as string | null) ?? null,
      photos: (item.photos ?? []).map((photo) => photo.id).sort(),
      tags: (item.tags ?? []).map((tag) => tag.id).sort(),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * PostgREST answers past its row cap with the first `POSTGREST_MAX_ROWS` rows
 * and no error. Turn that silent truncation into a failure the report shows.
 */
export function assertNotTruncated(what: string, got: number, expected: number): void {
  if (got !== expected) {
    throw new Error(`${what}: PostgREST returned ${got} of ${expected} rows (row cap ${POSTGREST_MAX_ROWS})`)
  }
}

// ---------- stats ----------

/** One collection item with its value history, as the sql and cypher contenders load it. */
export interface StatsItemRow {
  /** The top-level box the item counts towards (sparklines only). */
  root?: string
  id: string
  current_value: number | null
  acquisition_date: string | null
  acquisition_price: number | null
  /** `[value, recorded_at]` pairs, recorded_at as PostgREST prints it, ordered by recorded_at then id as the app loads them (ties pick the latest). */
  records: [number, string][]
}

/** Columns for a `StatsItemRow` from `public.items i`, with its value history folded into one JSON array. */
export const SQL_STATS_ITEM_COLUMNS = `
  i.id,
  i.current_value::float8 AS current_value,
  to_char(i.acquisition_date, 'YYYY-MM-DD') AS acquisition_date,
  i.acquisition_price::float8 AS acquisition_price,
  coalesce((SELECT json_agg(json_build_array(v.value::float8, to_char(v.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"'))
                     ORDER BY v.recorded_at, v.id)
            FROM public.value_history v WHERE v.item_id = i.id), '[]'::json) AS records`

/** Fields for a `StatsItemRow` from an `Item` bound to `i`. */
export const CYPHER_STATS_ITEM_FIELDS = `
  i.id AS id,
  i.current_value AS current_value,
  i.acquisition_date AS acquisition_date,
  i.acquisition_price AS acquisition_price,
  COLLECT { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN [v.value, v.recorded_at] ORDER BY v.recorded_at, v.id } AS records`

export function statsRowsFromGraph(rows: GraphRow[]): StatsItemRow[] {
  return rows.map((row) => ({
    root: row.root as string | undefined,
    id: row.id as string,
    current_value: (row.current_value as number | null) ?? null,
    acquisition_date: pgDate(row.acquisition_date),
    acquisition_price: (row.acquisition_price as number | null) ?? null,
    records: ((row.records as [number, unknown][]) ?? []).map(([value, at]) => [value, pgTimestamp(at) as string]),
  }))
}

/** `buildBoxStats` over loaded rows: the computation every contender times. */
export function statsFromRows(rows: readonly StatsItemRow[], today: string): BoxStatsSeries {
  const records: BoxStatsValueRecord[] = []
  rows.forEach((row) =>
    row.records.forEach(([value, recordedAt]) => records.push({ item_id: row.id, value, recorded_at: recordedAt }))
  )
  return buildBoxStats(rows, groupValueRecordsByItem(records), today)
}

/** What must match for a stats series: totals and every point, in cents. */
export function statsFingerprint(stats: BoxStatsSeries): unknown {
  return {
    currentValue: cents(stats.currentValue),
    totalAcquisition: cents(stats.totalAcquisition),
    valuePoints: stats.valueHistory.length,
    acquisitionPoints: stats.acquisitionHistory.length,
    valueHistory: stats.valueHistory.map((point) => [point.date, cents(point.value)]),
    acquisitionHistory: stats.acquisitionHistory.map((point) => [point.date, cents(point.cumulativeAcquisition)]),
  }
}

/** A fixed "today" so every contender builds the same last point. */
export function fixedToday(): string {
  return new Date().toISOString().slice(0, 10)
}

/** The focus user's top-level box whose subtree holds the most collection items. */
export async function busiestTopLevelBox(ctx: BenchContext): Promise<{ boxId: string; items: number }> {
  const rows = await ctx.sql<{ id: string; n: number }>(
    `WITH RECURSIVE tree AS (
       SELECT id, id AS root FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL
       UNION ALL
       SELECT child.id, tree.root FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
     )
     SELECT tree.root AS id, count(i.id)::int AS n
     FROM tree LEFT JOIN public.items i ON i.box_id = tree.id AND i.user_id = $1 AND NOT i.is_wishlist
     GROUP BY tree.root ORDER BY n DESC, tree.root LIMIT 1`,
    [ctx.focusUserId]
  )
  if (!rows[0]) throw new Error("setup: the focus user has no top-level box")
  return { boxId: rows[0].id, items: rows[0].n }
}

const none: never[] = []
export default none
