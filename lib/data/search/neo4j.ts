import { ITEM_WITH_EMBEDS_PLAIN_RETURN, mapItemWithEmbedsPlain } from "@/lib/graph/mappers"
import { readRows } from "@/lib/graph/tx"
import { searchRegexes } from "./postgrest-ilike"
import type { ItemRow, SearchData } from "./types"

/*
 * Anchored on `(:User {id: $userId})` and `user_id` on every node returned:
 * there is no RLS behind these queries. One auto-committed statement.
 *
 * Matching is a full-string regex per ILIKE pattern (see postgrest-ilike.ts),
 * not the full-text index: that tokenises and would match different items.
 */

/**
 * At most this many items per search. PostgREST caps every response at 1000
 * rows (`max_rows`), so the Supabase search never returned more either. The
 * order is the Supabase order (`position` ascending, nulls last) plus `id` to
 * break ties, so the cut is deterministic here; Supabase orders ties
 * arbitrarily, so past 1000 matches the two may differ among tied positions.
 */
export const SEARCH_RESULT_LIMIT = 1000

const SEARCH_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(i:Item {user_id: $userId})
  WHERE i.is_wishlist = false
    AND ($namePatterns IS NULL
      OR any(pattern IN $namePatterns WHERE i.name =~ pattern)
      OR any(pattern IN $descriptionPatterns WHERE i.description =~ pattern))
  WITH i ORDER BY i.position, i.id LIMIT toInteger($limit)
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.position, i.id`

export interface GraphSearchOptions {
  /** Defaults to `SEARCH_RESULT_LIMIT`; tests lower it. */
  limit?: number
}

export function createGraphSearch(options: GraphSearchOptions = {}): SearchData {
  const limit = options.limit ?? SEARCH_RESULT_LIMIT
  return {
    async searchItems(userId, term) {
      const regexes = searchRegexes(term)
      const rows = await readRows(SEARCH_ITEMS, {
        userId,
        namePatterns: regexes ? regexes.name : null,
        descriptionPatterns: regexes ? regexes.description : [],
        limit,
      })
      return rows.map((row) => mapItemWithEmbedsPlain(row) as ItemRow)
    },
  }
}
