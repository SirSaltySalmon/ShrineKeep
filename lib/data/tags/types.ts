import { TAG_COLORS, type TagColor } from "@/lib/types"

/** The tag cap `app/api/tags/route.ts` and the settings page enforce. */
export const MAX_TAGS_PER_USER = 256

/** What callers show for a name that is taken (`UNIQUE(user_id, name)`, Postgres 23505). */
export const DUPLICATE_TAG_MESSAGE = "A tag with this name already exists."

/** Returned in place of a request id that is not a UUID (neo4j mode validates ids up front). */
export const INVALID_TAG_ID = "Invalid tag id"

export function isTagColor(value: unknown): value is TagColor {
  return typeof value === "string" && (TAG_COLORS as readonly string[]).includes(value)
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** Fields a rename / recolour may change. At least one is set. */
export interface TagChanges {
  name?: string
  color?: TagColor
}

/**
 * The `{ data, error }` pair the settings page has always handled, so it
 * treats both backends alike: `error.code === "23505"` is a duplicate name,
 * anything else is shown by its message.
 */
export interface TagCallResult<T> {
  data: T | null
  error: { code?: string; message: string } | null
}
