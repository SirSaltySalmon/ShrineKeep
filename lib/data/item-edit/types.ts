import type { createSupabaseServerClient } from "@/lib/supabase/server"

export type ServerSupabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export class ItemNotFoundError extends Error {
  constructor() {
    super("Item not found")
    this.name = "ItemNotFoundError"
  }
}

/** What `applyItemPatch` resolves with on either backend. */
export interface ItemPatchResult {
  itemId: string
  operations: string[]
}

/** `id` and `updated_at` of an item, as the suggestion apply routes compare them. */
export interface ItemUpdatedAt {
  id: string
  updated_at: string
}

/** A photo row removed by the graph, with whether another photo of the user still uses its file. */
export interface DeletedGraphPhoto {
  id: string
  storage_path: string | null
  asset_id: string | null
  /** Some photo the user still owns references the same `storage_path`. */
  path_still_referenced: boolean
}

/**
 * Shaped like the PostgREST error for a CHECK violation or a trigger's
 * `RAISE ... USING ERRCODE = '23514'`, so neo4j mode fails the way Postgres does.
 */
export class GraphCheckViolationError extends Error {
  readonly code = "23514"
  constructor(message: string) {
    super(message)
    this.name = "GraphCheckViolationError"
  }
}

/** `numeric(10,2)` overflow, raised by Postgres as 22003. */
export class GraphNumericOverflowError extends Error {
  readonly code = "22003"
  constructor() {
    super("numeric field overflow")
    this.name = "GraphNumericOverflowError"
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}
