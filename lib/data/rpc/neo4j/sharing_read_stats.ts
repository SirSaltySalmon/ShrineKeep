import neo4j from "neo4j-driver"
import { readRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import {
  buildStatsPayload,
  parseDay,
  utcDayOfEpochSeconds,
  utcToday,
  type StatsItem,
} from "./sharing_read_stats_series"

/**
 * Neo4j port of `public.sharing_read_stats(p_owner_id, p_viewer_id, p_box_id, p_from, p_to)`
 * (final definition: `20261119100000_public_stats_match_owner_series.sql`;
 * `visible_connected_box_ids` from `20260908150000_audience_ceiling.sql`,
 * `stats_buckets` from `20260908120000_public_stats.sql`).
 *
 * One read statement does what the SQL spreads over its visibility helpers:
 * - the `sharing_read_context` gate: the owner is publishable and neither user
 *   blocks the other (otherwise `not_found`), plus the viewer category and the
 *   revision the payload echoes;
 * - the scope: the requested box, or every top-level box when none is
 *   requested, and the boxes below reached through visible boxes only (a
 *   hidden box stops the walk, so visible boxes under it are not included);
 * - the permitted items: owned (non-wishlist) items in a scope box that shares
 *   financials, plus, for the whole profile, the root items when the root
 *   shares financials and its collection audience admits the viewer;
 * - each permitted item's value points.
 *
 * The buckets, the "as of" values and the sums are then built in TypeScript
 * (`sharing_read_stats_series.ts`). A box is visible when its
 * `collection_visibility` is `public`, or `friends` and the viewer is the
 * owner or an accepted friend; `private` is never visible, not even to the
 * owner (`audience_allows`).
 */

const MAX_VISIBLE_BOXES = 8000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What PostgREST reports when an argument does not cast to the parameter's type (before the function body runs). */
class InvalidArgumentError extends Error {
  constructor(
    readonly code: string,
    type: string,
    value: unknown
  ) {
    super(`invalid input syntax for type ${type}: "${String(value)}"`)
    this.name = "InvalidArgumentError"
  }
}

function uuidArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "string" || !UUID.test(value)) throw new InvalidArgumentError("22P02", "uuid", value)
  return value.toLowerCase()
}

/**
 * `p_from` / `p_to` as `YYYY-MM-DD` (what `read-core` sends). Postgres reports
 * a malformed date as 22007 and an impossible one (`2024-02-30`, year 0) as
 * 22008; the other spellings Postgres accepts (`today`, `Jan 5 2024`) are
 * rejected here.
 */
function dateArg(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new InvalidArgumentError("22007", "date", value)
  const day = Number(value.slice(0, 4)) === 0 ? null : parseDay(value)
  if (day === null) throw new InvalidArgumentError("22008", "date", value)
  return day
}

/** `audience_allows` for an audience-valued expression, given the row's `readable` and `friendsSee` flags. */
const visible = (audience: string) =>
  `(readable AND (${audience} = 'public' OR (${audience} = 'friends' AND friendsSee)))`

const STATS = `
MATCH (owner:User {id: $ownerId})
WITH owner,
  NOT coalesce(owner.is_sandbox, false) AND owner.public_access_disabled_at IS NULL AS publishable,
  $viewerId IS NOT NULL AND EXISTS { MATCH (owner)-[:BLOCKS]-(:User {id: $viewerId}) } AS blocked,
  $viewerId IS NOT NULL AND EXISTS { MATCH (owner)-[:FRIENDS_WITH]-(:User {id: $viewerId}) } AS friends
WITH owner, publishable AND NOT blocked AS readable,
  coalesce($viewerId = $ownerId, false) OR friends AS friendsSee,
  CASE WHEN $viewerId IS NULL THEN 'guest' WHEN $viewerId = $ownerId THEN 'owner' WHEN friends THEN 'friend' ELSE 'stranger' END AS category
WITH owner, readable, friendsSee, category, COLLECT {
  MATCH (start:Box {id: $boxId, user_id: $ownerId})
  RETURN start
  UNION
  MATCH (owner)-[:ROOT_BOX]->(start:Box {user_id: $ownerId})
  WHERE $boxId IS NULL
  RETURN start
} AS starts
WITH owner, readable, friendsSee, category, [start IN starts WHERE ${visible("start.collection_visibility")}] AS visibleStarts
// The walk applies the visibility predicate to every box it steps onto, so it
// stops at a hidden box (the recursive CTE's join condition).
WITH owner, readable, friendsSee, category, visibleStarts, COLLECT {
  UNWIND visibleStarts AS start
  MATCH (start) (()<-[:CHILD_OF]-(step:Box WHERE step.user_id = $ownerId AND ${visible("step.collection_visibility")}))* (box:Box)
  RETURN DISTINCT box
} AS scope
WITH owner, readable, friendsSee, category, visibleStarts, scope, size(scope) AS boxCount
// One row per permitted item, after one head row that always comes back with
// the gate's answers: never one record holding every item (the driver decodes
// a single huge record far more slowly than the same data as many rows).
CALL (owner, readable, friendsSee, scope, boxCount) {
  RETURN 'head' AS kind, null AS item
  UNION ALL
  UNWIND CASE WHEN readable AND boxCount <= ${MAX_VISIBLE_BOXES} THEN [1] ELSE [] END AS go
  CALL (owner, readable, friendsSee, scope) {
    UNWIND scope AS box
    MATCH (box)<-[:IN_BOX]-(item:Item {user_id: $ownerId})
    WHERE coalesce(box.share_financials, false) AND NOT coalesce(item.is_wishlist, false)
    RETURN item
    UNION
    MATCH (owner)-[:ROOT_ITEM]->(item:Item {user_id: $ownerId})
    WHERE $boxId IS NULL AND coalesce(owner.root_share_financials, false)
      AND ${visible("coalesce(owner.root_collection_visibility, 'private')")}
      AND NOT coalesce(item.is_wishlist, false)
    RETURN item
  }
  RETURN 'item' AS kind, item
}
RETURN readable, category, toString(owner.sharing_revision) AS revision,
  size(visibleStarts) > 0 AS startVisible, boxCount, kind,
  item.current_value AS currentValue,
  item.acquisition_price AS acquisitionPrice,
  toString(item.acquisition_date) AS acquisitionDate,
  CASE WHEN item IS NULL THEN [] ELSE COLLECT {
    MATCH (item)-[:HAS_VALUE]->(point:ValuePoint)
    RETURN [point.recorded_at.epochMillis, point.recorded_at.nanosecond, point.id, point.value] AS entry
  } END AS points
`

type ItemRow = {
  currentValue: unknown
  acquisitionPrice: unknown
  acquisitionDate: unknown
  points: [unknown, unknown, unknown, unknown][]
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (neo4j.isInt(value)) return (value as { toNumber(): number }).toNumber()
  return typeof value === "number" ? value : Number(value)
}

/** An amount from a `numeric(10,2)` column, in integer cents. */
function cents(value: unknown): number | null {
  const amount = toNumber(value)
  return amount === null ? null : Math.round(amount * 100)
}

function toStatsItem(row: ItemRow): StatsItem {
  const points = row.points
    // epochMillis is a true floor; Neo4j rounds epochSeconds towards zero before 1970.
    .map(([millis, nanos, id, value]) => ({
      seconds: Math.floor((toNumber(millis) ?? 0) / 1000),
      nanos: toNumber(nanos) ?? 0,
      id: String(id),
      value: cents(value) ?? 0,
    }))
    // ORDER BY recorded_at, id: the SQL takes the last of these at or before each day (recorded_at DESC, id DESC).
    .sort((a, b) => a.seconds - b.seconds || a.nanos - b.nanos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((point) => ({ day: utcDayOfEpochSeconds(point.seconds), value: point.value }))
  const date = typeof row.acquisitionDate === "string" ? parseDay(row.acquisitionDate) : null
  return {
    currentValue: cents(row.currentValue),
    acquisitionPrice: cents(row.acquisitionPrice),
    acquisitionDay: date,
    points,
  }
}

const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const ownerId = uuidArg(args.p_owner_id)
  const viewerId = uuidArg(args.p_viewer_id)
  const boxId = uuidArg(args.p_box_id)
  const from = dateArg(args.p_from)
  const to = dateArg(args.p_to)

  if (from !== null && to !== null && from > to) return fail("invalid_input", 400)
  // owner_is_publishable(NULL) is false.
  if (ownerId === null) return fail("not_found", 404)

  const today = utcToday()
  const rows = await readRows(STATS, { ownerId, viewerId, boxId })
  // Every row repeats the gate's answers; the head row is there even when no item is permitted.
  const row = rows[0]
  if (!row || row.readable !== true) return fail("not_found", 404)
  if (boxId !== null && row.startVisible !== true) return fail("not_found", 404)
  if ((toNumber(row.boxCount) ?? 0) > MAX_VISIBLE_BOXES) return fail("temporarily_unavailable", 503)

  const items = rows.filter((entry) => entry.kind === "item").map((entry) => toStatsItem(entry as unknown as ItemRow))
  const payload = buildStatsPayload(items, from, to, today)
  return ok({
    ...payload,
    revision: row.revision === null || row.revision === undefined ? null : String(row.revision),
    viewerCategory: row.category,
  })
}

export default handler
