import { audienceRankCypher as rank } from "@/lib/graph/audience"

/**
 * Shared pieces of the four sharing-settings handlers
 * (`sharing_preview_box`, `sharing_update_box`, `sharing_read_owner_settings`,
 * `sharing_update_owner_settings`): the argument casts PostgREST performs
 * before an SQL function body runs, a few Postgres string semantics, and
 * Cypher fragments for the audience rules.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AUDIENCES = ["private", "friends", "public"]
const BIGINT_MAX = BigInt("9223372036854775807")
const BIGINT_MIN = BigInt("-9223372036854775808")

/** What PostgREST reports when an argument does not cast to its SQL type (before the function body runs). */
export class ArgumentCastError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "ArgumentCastError"
  }
}

const absent = (value: unknown): value is null | undefined => value === null || value === undefined

/** `uuid` argument: null stays null, anything else must be a uuid (lower-cased). */
export function uuidArg(value: unknown): string | null {
  if (absent(value)) return null
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new ArgumentCastError("22P02", `invalid input syntax for type uuid: "${String(value)}"`)
  }
  return value.toLowerCase()
}

/** `public.sharing_audience` argument. */
export function audienceArg(value: unknown): string | null {
  if (absent(value)) return null
  if (typeof value !== "string" || AUDIENCES.indexOf(value) < 0) {
    throw new ArgumentCastError("22P02", `invalid input value for enum sharing_audience: "${String(value)}"`)
  }
  return value
}

/** `boolean` argument. JSON booleans, and the text spellings Postgres accepts for the common cases. */
export function booleanArg(value: unknown): boolean | null {
  if (absent(value)) return null
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const text = value.trim().toLowerCase()
    if (["t", "true", "y", "yes", "on", "1"].indexOf(text) >= 0) return true
    if (["f", "false", "n", "no", "off", "0"].indexOf(text) >= 0) return false
  }
  throw new ArgumentCastError("22P02", `invalid input syntax for type boolean: "${String(value)}"`)
}

/** `bigint` argument, returned as a canonical decimal string (so `"007"` compares equal to `"7"`). */
export function bigintArg(value: unknown): string | null {
  if (absent(value)) return null
  const text =
    typeof value === "number" && Number.isInteger(value)
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : null
  if (text === null || !/^[+-]?\d+$/.test(text)) {
    throw new ArgumentCastError("22P02", `invalid input syntax for type bigint: "${String(value)}"`)
  }
  const parsed = BigInt(text)
  if (parsed > BIGINT_MAX || parsed < BIGINT_MIN) {
    throw new ArgumentCastError("22003", `value "${text}" is out of range for type bigint`)
  }
  return parsed.toString()
}

/** `text` argument. */
export function textArg(value: unknown): string | null {
  if (absent(value)) return null
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)
}

/** Postgres `btrim(text)`: strips spaces only, not other whitespace. */
export function pgBtrim(value: string): string {
  return value.replace(/^ +| +$/g, "")
}

/** Postgres `char_length`: counts code points, not UTF-16 units. */
export function charLength(value: string): number {
  return Array.from(value).length
}

/** `least()` over the `sharing_audience` enum, a missing value counting as private. */
export function narrowerCypher(a: string, b: string): string {
  return `CASE WHEN ${rank(a)} <= ${rank(b)} THEN coalesce(${a}, 'private') ELSE coalesce(${b}, 'private') END`
}

/** `sharing_private.owner_is_publishable` for a bound `User` node (false when the node is missing). */
export function publishableCypher(owner: string): string {
  return `(${owner} IS NOT NULL AND NOT coalesce(${owner}.is_sandbox, false) AND ${owner}.public_access_disabled_at IS NULL)`
}

/**
 * The owner's wishlist summary as `sharing_read_owner_settings` reports it:
 * all wishlist items, and those a guest may see (`wishlist_item_is_visible(id, NULL)`):
 * the owner can publish and the item's container audience (target box, else the
 * saved detached audience, else the root) is public. Needs `owner` bound.
 */
export const WISHLIST_COUNTS = `
  COUNT { MATCH (owner)-[:OWNS]->(w:Item) WHERE w.is_wishlist = true } AS wishlistTotal,
  CASE WHEN ${publishableCypher("owner")} THEN COUNT {
    MATCH (owner)-[:OWNS]->(w:Item)
    WHERE w.is_wishlist = true AND coalesce(
      COLLECT { MATCH (w)-[:WISHLIST_FOR]->(t:Box {user_id: owner.id}) RETURN coalesce(t.wishlist_visibility, 'private') }[0],
      w.wishlist_detached_visibility,
      owner.root_wishlist_visibility
    ) = 'public'
  } ELSE 0 END AS wishlistVisible`
