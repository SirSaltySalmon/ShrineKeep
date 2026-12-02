import type { ValueHistory } from "@/lib/types"

/**
 * Value history (the `value_history` table, `ValuePoint` nodes in the graph):
 * the owner's dated values of one item, read and edited from the item dialog's
 * value graph.
 */
export type ValueHistoryRow = ValueHistory

/** Shown to callers in place of a request id that is not a UUID (neo4j mode validates ids up front). */
export const INVALID_ITEM_ID = "Invalid item id"
export const INVALID_VALUE_POINT_ID = "Invalid value point id"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** `value_history.value` is `DECIMAL(10,2)`: anything that rounds to 1e8 or more overflows in Postgres. */
const VALUE_LIMIT = 1e8

/**
 * A value as Postgres stores it in `DECIMAL(10,2)`: rounded to cents, half away
 * from zero (decimal rounding of the number as written, so 1.005 becomes 1.01
 * as it does in Postgres). Null when the value is not finite or overflows the
 * column; Postgres rejects those with `numeric field overflow`.
 */
export function toStoredValue(value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  const sign = value < 0 ? -1 : 1
  const text = String(Math.abs(value))
  // Shift the decimal point in the text, not by multiplying, so 1.005 is not 100.49999.
  const cents = text.indexOf("e") >= 0 ? Math.round(Math.abs(value) * 100) : Math.round(Number(`${text}e2`))
  const rounded = sign * Number(`${cents}e-2`)
  if (!Number.isFinite(rounded) || Math.abs(rounded) >= VALUE_LIMIT) return null
  // `-0` would print as 0 in JSON but compare unequal with Object.is in tests.
  return rounded === 0 ? 0 : rounded
}

/**
 * A request timestamp as the ISO string Cypher's `datetime()` accepts, or null
 * when it is not a date. The browser sends `Date.toISOString()`; anything
 * `Date.parse` understands is accepted, like Postgres accepts many formats.
 */
export function toIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return null
  const iso = new Date(ms).toISOString()
  // Years outside 0000-9999 print as `+010000-...`, which Cypher's `datetime()` rejects.
  return /^\d{4}-/.test(iso) ? iso : null
}
