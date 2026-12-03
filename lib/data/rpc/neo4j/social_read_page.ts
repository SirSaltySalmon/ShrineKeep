import { pgTimestamp } from "@/lib/graph/mappers"
import { readRows, type GraphRow } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import {
  bigintArg,
  blockedBetween,
  displayNicknameCypher,
  isUuid,
  publicIdentity,
  publishable,
  textArg,
  trimSpaces,
  uuidArg,
} from "./social_shared"

/**
 * Neo4j port of `public.social_read_page(p_actor_id, p_surface, p_direction,
 * p_query, p_after_key, p_expected_revision)` (final definition:
 * `20260907144600_social_list_reads.sql`, identities from
 * `20260908210000_unify_display_name.sql`).
 *
 * Keyset pages of 21 rows (one lookahead) for `friends`, `requests`
 * (incoming / outgoing), `notifications` and `blocks`, newest first with the
 * id as the tie-break, each one statement anchored on the actor. Cursor keys
 * never grant access: every page re-applies the publishable and block filters.
 */

const PAGE_ROWS = 21
const MAX_QUERY_CHARACTERS = 64

/** `(at, id) < (afterValue, afterId)` as a row comparison. */
function before(at: string, id: string): string {
  return `($afterValue IS NULL OR ${at} < datetime($afterValue) OR (${at} = datetime($afterValue) AND ${id} < $afterId))`
}

const HEAD = "MATCH (me:User {id: $actorId}) WITH me, toString(coalesce(me.sharing_revision, 0)) AS revision"

const FRIENDS = `${HEAD}
RETURN revision, COLLECT {
  MATCH (me)-[f:FRIENDS_WITH]-(friend:User)
  WHERE ${publishable("friend")} AND NOT ${blockedBetween("me", "friend")}
    AND ($query IS NULL OR toLower(${displayNicknameCypher("friend")}) CONTAINS toLower($query))
    AND ${before("f.accepted_at", "friend.id")}
  RETURN {at: f.accepted_at, id: friend.id, name: friend.name} AS row
  ORDER BY f.accepted_at DESC, friend.id DESC
  LIMIT ${PAGE_ROWS}
} AS rows`

const requests = (pattern: string) => `${HEAD}
RETURN revision, COLLECT {
  MATCH ${pattern}
  WHERE ${publishable("other")} AND NOT ${blockedBetween("me", "other")}
    AND ${before("r.created_at", "r.request_id")}
  RETURN {at: r.created_at, id: r.request_id, version: toString(r.version), other: other.id, name: other.name} AS row
  ORDER BY r.created_at DESC, r.request_id DESC
  LIMIT ${PAGE_ROWS}
} AS rows`

const OUTGOING = requests("(me)-[r:REQUESTED]->(other:User)")
const INCOMING = requests("(me)<-[r:REQUESTED]-(other:User)")

const NOTIFICATIONS = `${HEAD}
RETURN revision,
  COUNT {
    MATCH (me)<-[:TO]-(n:Notification)-[:FROM]->(actor:User)
    WHERE n.read_at IS NULL AND n.resolved_at IS NULL
      AND ${publishable("actor")} AND NOT ${blockedBetween("me", "actor")}
  } AS unread,
  COLLECT {
    MATCH (me)<-[:TO]-(n:Notification)-[:FROM]->(actor:User)
    WHERE ${publishable("actor")} AND NOT ${blockedBetween("me", "actor")}
      AND ${before("n.created_at", "n.id")}
    RETURN {
      at: n.created_at, id: n.id, kind: n.kind, read_at: n.read_at, actor: actor.id, name: actor.name,
      action: CASE WHEN n.kind = 'request' AND n.resolved_at IS NULL THEN COLLECT {
        MATCH (me)-[r:REQUESTED]-(actor)
        WHERE r.request_id = n.event_id
        RETURN {requestId: r.request_id, version: toString(r.version)}
      }[0] END
    } AS row
    ORDER BY n.created_at DESC, n.id DESC
    LIMIT ${PAGE_ROWS}
  } AS rows`

const BLOCKS = `${HEAD}
RETURN revision, COLLECT {
  MATCH (me)-[b:BLOCKS]->(blocked:User)
  WHERE ${before("b.created_at", "blocked.id")}
  RETURN {at: b.created_at, id: blocked.id} AS row
  ORDER BY b.created_at DESC, blocked.id DESC
  LIMIT ${PAGE_ROWS}
} AS rows`

/**
 * The `timestamptz` forms a cursor key can carry, as an ISO string Neo4j's
 * `datetime()` reads. Postgres reads more forms than this (it is the server's
 * own output that round-trips here); anything else is `invalid_input`, as a
 * failed cast is in the SQL.
 */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i

function timestampArg(value: string): string | null {
  const match = TIMESTAMP.exec(value.trim())
  if (!match) return null
  const [, date, time, zone] = match
  let offset = zone === undefined || zone.toUpperCase() === "Z" ? "Z" : zone
  if (/^[+-]\d{2}$/.test(offset)) offset += ":00"
  else if (/^[+-]\d{4}$/.test(offset)) offset = `${offset.slice(0, 3)}:${offset.slice(3)}`
  // Every field in range, so Neo4j's datetime() accepts what passes here (Date.parse would roll 02-30 over).
  const [year, month, day] = date.split("-").map(Number)
  const [hour = 0, minute = 0, second = 0] = (time ?? "").split(":").filter(Boolean).map(Number)
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second >= 60) return null
  if (Math.abs(Number(offset.slice(1, 3) || 0)) > 15) return null
  return `${date}T${time ?? "00:00:00"}${offset}`
}

type AfterKey = { value: string; id: string }

/** `p_after_key` checks: an object with string `id` (a uuid) and `value` (a timestamp). */
function afterKeyArg(value: unknown): AfterKey | null | "invalid" {
  if (value === null || value === undefined) return null
  if (typeof value !== "object" || Array.isArray(value)) return "invalid"
  const key = value as Record<string, unknown>
  if (!("id" in key) || !("value" in key) || typeof key.id !== "string" || typeof key.value !== "string")
    return "invalid"
  if (!isUuid(key.id)) return "invalid"
  const at = timestampArg(key.value)
  return at === null ? "invalid" : { id: key.id.toLowerCase(), value: at }
}

function keyed(row: Record<string, unknown>): { at: string; id: string } {
  return { at: pgTimestamp(row.at) as string, id: row.id as string }
}

function friendRow(row: Record<string, unknown>) {
  const { at, id } = keyed(row)
  return { key: { value: at, id }, item: { profile: publicIdentity(id, row.name), acceptedAt: at } }
}

function requestRow(row: Record<string, unknown>, direction: string) {
  const { at, id } = keyed(row)
  return {
    key: { value: at, id },
    item: {
      profile: publicIdentity(row.other as string, row.name),
      requestId: id,
      version: row.version,
      createdAt: at,
      direction,
    },
  }
}

function notificationRow(row: Record<string, unknown>) {
  const { at, id } = keyed(row)
  const action = row.action as { requestId: string; version: string } | null | undefined
  return {
    key: { value: at, id },
    item: {
      id,
      actor: publicIdentity(row.actor as string, row.name),
      kind: row.kind,
      createdAt: at,
      readAt: pgTimestamp(row.read_at),
      actionableRequest: action ? { requestId: action.requestId, version: action.version } : null,
    },
  }
}

function blockRow(row: Record<string, unknown>) {
  const { at, id } = keyed(row)
  return { key: { value: at, id }, item: { userId: id, createdAt: at } }
}

const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const actorId = uuidArg(args.p_actor_id)
  const surface = textArg(args.p_surface)
  const direction = textArg(args.p_direction)
  const rawQuery = textArg(args.p_query)
  const expectedRevision = bigintArg(args.p_expected_revision)
  const afterKey = afterKeyArg(args.p_after_key)
  if (actorId === null) return fail("authentication_required", 401)

  const queryText = rawQuery === null || trimSpaces(rawQuery) === "" ? null : trimSpaces(rawQuery)
  const invalid =
    surface === null ||
    !["friends", "requests", "notifications", "blocks"].includes(surface) ||
    (surface === "requests" && direction !== "incoming" && direction !== "outgoing") ||
    (surface !== "requests" && direction !== null) ||
    (surface !== "friends" && queryText !== null) ||
    Array.from(rawQuery ?? "").length > MAX_QUERY_CHARACTERS ||
    afterKey === "invalid"

  const cypher = invalid
    ? `${HEAD} RETURN revision`
    : surface === "friends"
      ? FRIENDS
      : surface === "requests"
        ? direction === "incoming"
          ? INCOMING
          : OUTGOING
        : surface === "notifications"
          ? NOTIFICATIONS
          : BLOCKS
  const key = afterKey === "invalid" ? null : afterKey
  const [head] = await readRows(cypher, {
    actorId,
    query: queryText,
    afterValue: key?.value ?? null,
    afterId: key?.id ?? null,
  })
  // Checked in the SQL order: the actor, then the revision, then the arguments.
  if (!head) return fail("not_found", 404)
  const revision = head.revision as string
  if (expectedRevision !== null && expectedRevision !== revision) return fail("cursor_reset", 409)
  if (invalid) return fail("invalid_input", 400)

  const found = (head.rows as GraphRow[] | null) ?? []
  if (surface === "friends") return ok({ rows: found.map(friendRow), revision, viewerCategory: "owner" })
  if (surface === "requests") {
    return ok({ rows: found.map((row) => requestRow(row, direction as string)), revision, viewerCategory: "owner" })
  }
  if (surface === "notifications") {
    const unread = Number(head.unread ?? 0)
    return ok({
      rows: found.map(notificationRow),
      revision,
      viewerCategory: "owner",
      unreadCount: Math.min(unread, 100),
      unreadCountCapped: unread > 100,
    })
  }
  return ok({ rows: found.map(blockRow), revision, viewerCategory: "owner" })
}

export default handler
