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

const SEARCH_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(i:Item {user_id: $userId})
  WHERE i.is_wishlist = false
    AND ($namePatterns IS NULL
      OR any(pattern IN $namePatterns WHERE i.name =~ pattern)
      OR any(pattern IN $descriptionPatterns WHERE i.description =~ pattern))
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.position, i.id`

export function createGraphSearch(): SearchData {
  return {
    async searchItems(userId, term) {
      const regexes = searchRegexes(term)
      const rows = await readRows(SEARCH_ITEMS, {
        userId,
        namePatterns: regexes ? regexes.name : null,
        descriptionPatterns: regexes ? regexes.description : [],
      })
      return rows.map((row) => mapItemWithEmbedsPlain(row) as ItemRow)
    },
  }
}
