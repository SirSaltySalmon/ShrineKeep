import type { Box } from "@/lib/types"

/** One box to create, already trimmed and defaulted the way `createBoxes` in `lib/api/create-box.ts` does. */
export interface NewBox {
  name: string
  description: string | null
  parent_box_id: string | null
  position: number
}

/** What the box picker dialog shows for one level of the tree. */
export interface BoxPickerLevel {
  /** The box being looked at, or null at the top level (or when it is not the user's). */
  currentBox: Box | null
  /** Its children (top-level boxes when `boxId` is null), by position. */
  childBoxes: Box[]
}

export interface BoxIdentity {
  name: string
  description: string | null
}

/** Shown to callers in place of a request id that is not a UUID (neo4j mode validates ids up front). */
export const INVALID_BOX_ID = "Invalid box id"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}
