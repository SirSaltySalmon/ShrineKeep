import type { ItemRow, TagRow } from "@/lib/data/dashboard/types"

export type { ItemRow, TagRow }

/** The search page's reads (app/dashboard/search/search-results-client.tsx), in domain terms. */
export interface SearchData {
  /**
   * Every owned, non-wishlist item whose name or description matches the term
   * the way PostgREST's `or=(name.ilike.%term%,description.ilike.%term%)` does,
   * with photos and tags, by `position`. An empty (or blank) term returns every
   * owned, non-wishlist item. No pagination: everything that matches.
   */
  searchItems(userId: string, term: string): Promise<ItemRow[]>
}
