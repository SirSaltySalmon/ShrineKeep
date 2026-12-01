import type { createSupabaseServerClient } from "@/lib/supabase/server"

export type ServerSupabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/** An `items` row with `photos (*)` and `item_tags ( tag:tags (*) )` embedded, as PostgREST returns it. */
export type WishlistItemRow = Record<string, unknown>

/** `item_tags(tag:tags(id, name))` as PostgREST embeds it. */
export type ContextTagLink = { tag: { id: string; name: string } }

/** A row of `select("id, name, description, current_value, acquisition_price, updated_at, item_tags(tag:tags(id, name))")`. */
export interface CollectionContextRow {
  id: string
  name: string
  description: string | null
  current_value: number | null
  acquisition_price: number | null
  /** As PostgREST prints a `timestamptz`; the suggestion apply routes compare it verbatim. */
  updated_at: string
  item_tags: ContextTagLink[]
}

/** A row of `select("id, name, description, expected_price, current_value, updated_at, wishlist_target_box_id, item_tags(tag:tags(id, name))")`. */
export interface WishlistContextRow {
  id: string
  name: string
  description: string | null
  expected_price: number | null
  current_value: number | null
  updated_at: string
  wishlist_target_box_id: string | null
  item_tags: ContextTagLink[]
}

/** Which of the user's owned (non-wishlist) items a collection-context page covers. */
export interface CollectionContextPageScope {
  /** The box whose items are listed (already checked to be the user's), or `null` for no box filter. */
  boxId: string | null
  /** With `boxId`: the box and its whole subtree. Without: every owned item instead of the root ones. */
  includeDescendants: boolean
  offset: number
  limit: number
}

export interface CollectionContextPage {
  rows: CollectionContextRow[]
  total: number
}

/** Which of the user's wishlist items a wishlist-context read covers. */
export interface WishlistContextScope {
  /** Resolve exactly these ids (no pagination); overrides `all` and `boxId`. */
  itemIds: string[] | null
  /** Every wishlist item. */
  all: boolean
  /** Items targeting this (owned) box; `null` means items with no target. Ignored with `all`. */
  boxId: string | null
  offset: number
  limit: number
}

export interface WishlistContextPage {
  rows: WishlistContextRow[]
  /** The match count before pagination (PostgREST `count: "exact"`); for `itemIds` reads, the row count. */
  total: number
  /** Names of the user's boxes the rows target, by box id. */
  boxNames: Record<string, string>
}

/** The reads behind the owner's wishlist page and the two agent-context routes. */
export interface WishlistData {
  /** The user's wishlist items with photos and tags, newest first. */
  listWishlistItems(userId: string): Promise<WishlistItemRow[]>
  /** The user's owned items among `itemIds` (order not guaranteed). */
  resolveCollectionItems(userId: string, itemIds: string[]): Promise<CollectionContextRow[]>
  /** One page of the user's owned items in a scope, by position then id. */
  pageCollectionItems(userId: string, scope: CollectionContextPageScope): Promise<CollectionContextPage>
  /** The user's wishlist items in a scope, newest first, with their target boxes' names. */
  readWishlistContext(userId: string, scope: WishlistContextScope): Promise<WishlistContextPage>
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}
