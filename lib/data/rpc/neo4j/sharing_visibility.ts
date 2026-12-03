import { fail } from "./shared"

/**
 * Shared pieces of the public-read ports (`sharing_read_context`,
 * `sharing_read_page`, `sharing_read_item_detail`,
 * `sharing_resolve_wishlist_token`).
 *
 * The SQL helpers they replace live in schema `sharing_private`
 * (`owner_is_publishable`, `pair_is_blocked`, `pair_is_friends`,
 * `audience_allows`, `collection_box_is_visible`, `container_audience`, ...).
 * Every one of them starts with "the owner is publishable and there is no
 * block in either direction", which is exactly the gate `sharing_read_context`
 * applies before anything else. So each statement here computes that gate and
 * the viewer category once, in `contextCypher`, and every audience check after
 * it reduces to `visibleTo(...)`: `public`, or `friends` when the viewer is the
 * owner or an accepted friend. `private` is never visible, not even to the
 * owner. Thanks to the write-time audience ceiling, a box's stored audience is
 * its effective audience: no ancestor walk.
 */

/** Rows per page, including the one-row lookahead the read core uses to detect more. */
export const PAGE_LIMIT = 21

/**
 * The context head of every public-read statement. `ownerMatch` must bind
 * `owner` (as an OPTIONAL MATCH, so the statement always returns one row).
 * Leaves bound: `owner`, `viewer`, `ok` (publishable and not blocked),
 * `category` (guest, owner, friend, stranger).
 *
 * Needs `$viewerId` (string or null).
 */
export function contextCypher(ownerMatch: string): string {
  return `
${ownerMatch}
OPTIONAL MATCH (viewer:User {id: $viewerId})
WITH owner, viewer,
  owner IS NOT NULL AND NOT coalesce(owner.is_sandbox, false) AND owner.public_access_disabled_at IS NULL AS publishable,
  CASE WHEN owner IS NULL OR viewer IS NULL THEN false
    ELSE EXISTS { MATCH (owner)-[:BLOCKS]-(viewer) } END AS blocked,
  CASE WHEN owner IS NULL OR viewer IS NULL THEN false
    ELSE EXISTS { MATCH (owner)-[:FRIENDS_WITH]-(viewer) } END AS friends
WITH owner, viewer, publishable AND NOT blocked AS ok,
  CASE
    WHEN $viewerId IS NULL THEN 'guest'
    WHEN owner IS NOT NULL AND $viewerId = owner.id THEN 'owner'
    WHEN friends THEN 'friend'
    ELSE 'stranger'
  END AS category`
}

/**
 * `audience_allows(audience, viewer, owner)` once `ok` is known to hold.
 * `expression` is an audience-valued Cypher expression; missing counts as private.
 */
export function visibleTo(expression: string): string {
  return `(coalesce(${expression}, 'private') = 'public' OR (coalesce(${expression}, 'private') = 'friends' AND category IN ['owner', 'friend']))`
}

/** The first photo by `is_thumbnail DESC, uploaded_at, id`, for an item bound to `i`. */
export const THUMBNAIL_REFERENCE = `COLLECT {
  MATCH (i)-[:HAS_PHOTO]->(thumb:Photo)
  RETURN thumb.id ORDER BY coalesce(thumb.is_thumbnail, false) DESC, thumb.uploaded_at, thumb.id LIMIT 1
}[0]`

export const notFound = () => fail("not_found", 404)
export const invalidInput = () => fail("invalid_input", 400)
export const cursorReset = () => fail("cursor_reset", 409)

/**
 * What PostgREST reports when an argument does not cast to the parameter's
 * type, before the function body runs. Thrown, so `callGraphRpc` turns it into
 * `{ data: null, error }` the way supabase-js reports it.
 */
export class InvalidInputSyntaxError extends Error {
  readonly code = "22P02"
  constructor(type: string, value: unknown) {
    super(`invalid input syntax for type ${type}: "${String(value)}"`)
    this.name = "InvalidInputSyntaxError"
  }
}

/** PostgREST could not find a function taking these arguments (a required one is missing). */
export class MissingArgumentError extends Error {
  readonly code = "PGRST202"
  constructor(name: string, argument: string) {
    super(`Could not find the function public.${name} without the argument ${argument}`)
    this.name = "MissingArgumentError"
  }
}

export function requireArgs(name: string, args: Record<string, unknown>, required: string[]): void {
  for (const argument of required) {
    if (!Object.prototype.hasOwnProperty.call(args, argument) || args[argument] === undefined) {
      throw new MissingArgumentError(name, argument)
    }
  }
}

/** Postgres `uuid` input: optional braces, hyphens allowed after any group of four digits. Returns the canonical form or null. */
export function parseUuid(value: string): string | null {
  const match = /^(\{)?([0-9a-f]{4}(?:-?[0-9a-f]{4}){7})(\})?$/i.exec(value.trim())
  if (!match || Boolean(match[1]) !== Boolean(match[3])) return null
  const hex = match[2].replace(/-/g, "").toLowerCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A `uuid` argument as PostgREST casts it: null stays null, anything that does not parse is a cast error. */
export function uuidArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === "string" ? parseUuid(value) : null
  if (parsed === null) throw new InvalidInputSyntaxError("uuid", value)
  return parsed
}

const INT64_MAX = BigInt("9223372036854775807")
const INT64_MIN = BigInt("-9223372036854775808")

/** A `bigint` argument as PostgREST casts it, as its canonical decimal text. */
export function bigintArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  let parsed: bigint | null = null
  if (typeof value === "number" && Number.isSafeInteger(value)) parsed = BigInt(value)
  else if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) parsed = BigInt(value.trim())
  if (parsed === null || parsed > INT64_MAX || parsed < INT64_MIN) throw new InvalidInputSyntaxError("bigint", value)
  return parsed.toString()
}

/** A `text` argument: PostgREST passes JSON scalars as their text. */
export function textArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === "string" ? value : JSON.stringify(value)
}

/** A `jsonb` argument as Postgres sees it: what survives JSON serialisation. SQL NULL for null. */
export function jsonbArg(value: unknown): unknown {
  if (value === null || value === undefined) return null
  return JSON.parse(JSON.stringify(value))
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * `text::timestamptz` for the ISO-like forms cursors use, normalised to
 * microseconds in UTC (Postgres rounds to microseconds; the session time zone
 * is UTC, so a value without an offset is UTC). Returns null for anything else,
 * which the SQL would report as `invalid_input` through its exception handler.
 *
 * Divergence: Postgres also accepts special values (`infinity`, `now`, `epoch`)
 * and other spellings; the port rejects them as `invalid_input`.
 */
export function parseTimestamptz(value: string): string | null {
  const match =
    /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?\s*$/i.exec(
      value
    )
  if (!match) return null
  const [, y, mo, d, h = "0", mi = "0", s = "0", fraction = "", zone] = match
  const year = Number(y),
    month = Number(mo),
    day = Number(d),
    hour = Number(h),
    minute = Number(mi),
    second = Number(s)
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null
  const base = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(Date.UTC(year, month - 1, day))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null
  let offsetMinutes = 0
  if (zone && zone.toUpperCase() !== "Z") {
    const digits = zone.slice(1).replace(":", "")
    const offsetHours = Number(digits.slice(0, 2))
    const offsetMins = digits.length > 2 ? Number(digits.slice(2, 4)) : 0
    if (offsetHours > 15 || offsetMins > 59) return null
    offsetMinutes = (zone[0] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMins)
  }
  let micros = fraction ? Math.round(Number(`0.${fraction}`) * 1e6) : 0
  let millis = base - offsetMinutes * 60_000
  if (micros >= 1_000_000) {
    millis += 1000
    micros -= 1_000_000
  }
  const instant = new Date(millis)
  if (Number.isNaN(instant.getTime())) return null
  return `${instant.toISOString().slice(0, 19)}.${String(micros).padStart(6, "0")}Z`
}

/** Nickname as the SQL builds it: `coalesce(nullif(btrim(name), ''), 'Collector-' || right(id, 8))`. */
export function nickname(name: unknown, ownerId: string): string {
  const trimmed = typeof name === "string" ? btrim(name) : ""
  return trimmed !== "" ? trimmed : `Collector-${ownerId.slice(-8)}`
}

/** `nullif(btrim(value), '')`. */
export function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = btrim(value)
  return trimmed === "" ? null : trimmed
}

/** Postgres `btrim(text)` removes spaces only. */
function btrim(value: string): string {
  return value.replace(/^ +| +$/g, "")
}
