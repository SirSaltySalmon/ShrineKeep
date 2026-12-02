/**
 * Item creation in domain terms, shared by the Supabase and Neo4j paths of
 * `createItems` (`lib/api/create-item.ts`).
 */

export type ItemPhotoInput = {
  url: string
  storage_path?: string | null
  asset_id?: string | null
  is_thumbnail: boolean
}

export interface CreateItemInput {
  /** Columns of the `items` row, as the routes build them. */
  itemData: Record<string, unknown>
  photos?: ItemPhotoInput[]
  tagIds?: string[]
  valueHistory?: { value: number; recorded_at: string }[]
  currentValue?: number | null
}

export interface CreateItemsResult {
  itemIds: string[]
  operations: string[]
}

/** What the preview modes of wishlist import and staged suggestions read to flag duplicates. */
export interface ExistingItemMatchRow {
  name: string | null
  is_wishlist: boolean
  box_id?: string | null
  wishlist_target_box_id?: string | null
}

/**
 * An error shaped like the one PostgREST returns when Postgres rejects a
 * statement (`code` is the SQLSTATE), for the checks neo4j mode re-implements
 * from column types, constraints and triggers: a bad uuid (22P02), a numeric
 * overflow (22003), a bad date (22007), a target that is not the owner's
 * (23514, `guard_item_targets`), an invalid photo asset (23514,
 * `guard_photo_asset`).
 */
export class PostgresLikeError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "PostgresLikeError"
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** Shown by the item routes in neo4j mode for a tag id that is not a UUID. */
export const INVALID_TAG_ID = "Invalid tag id"
