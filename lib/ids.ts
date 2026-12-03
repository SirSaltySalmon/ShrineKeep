/**
 * Id checks shared by routes, domain and data code. Import from here instead of
 * writing another UUID regex.
 */

/** Any 8-4-4-4-12 hex id, case-insensitive. What Postgres' `uuid` type accepts in canonical form. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An RFC 4122 UUID of version 1 to 5 with the RFC variant. The moderation routes accept only these. */
export const RFC_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** True for a string in canonical UUID form (any version). */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** True for an RFC 4122 version 1–5 UUID. Stricter than `isUuid`. */
export function isRfcUuid(value: unknown): value is string {
  return typeof value === "string" && RFC_UUID_PATTERN.test(value)
}
