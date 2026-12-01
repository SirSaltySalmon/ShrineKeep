/**
 * Orders for rows a statement returns unordered. Reads that stream one row
 * per entity (often from several branches of a `UNION ALL`) have no order the
 * database guarantees, so they sort here into the order the Supabase path
 * returns, with the same rules Cypher's `ORDER BY` follows.
 */

type Row = Record<string, unknown>

/** Ascending, nulls last (Cypher and Postgres both put nulls last in an ascending sort). */
export function compareNullsLast(left: unknown, right: unknown): number {
  const a = left === undefined ? null : left
  const b = right === undefined ? null : right
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (typeof a === "number" && typeof b === "number") return a - b
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}

/** Two ids as strings, as `ORDER BY x.id` compares them. */
export function compareIds(left: unknown, right: unknown): number {
  const a = String(left)
  const b = String(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/** Two `epochPair` values (`[epochMillis, nanosecond]`) in time order, nulls last. */
export function compareEpochPairs(left: unknown, right: unknown): number {
  const a = Array.isArray(left) && left[0] !== null && left[0] !== undefined ? left : null
  const b = Array.isArray(right) && right[0] !== null && right[0] !== undefined ? right : null
  if (a === null || b === null) return compareNullsLast(a, b)
  return Number(a[0]) - Number(b[0]) || Number(a[1] ?? 0) - Number(b[1] ?? 0)
}

/** `ORDER BY position, id`: nulls last, the id breaking ties. */
export function byPositionThenId<T>(a: T, b: T): number {
  const left = a as unknown as Row
  const right = b as unknown as Row
  return compareNullsLast(left.position, right.position) || compareIds(left.id, right.id)
}
