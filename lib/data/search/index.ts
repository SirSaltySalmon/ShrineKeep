import type { SupabaseClient } from "@supabase/supabase-js"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createGraphSearch } from "./neo4j"
import { createSupabaseSearch } from "./supabase"
import type { SearchData } from "./types"

export type { ItemRow, SearchData } from "./types"
export { SearchTermRejectedError } from "./postgrest-ilike"

/**
 * Server-side entry point for the search page's reads. The Supabase client is
 * used only in supabase mode; neo4j mode calls `ensureGraphUser` first.
 */
export function getSearchData(supabase: SupabaseClient): SearchData {
  if (getDataBackend() !== "neo4j") return createSupabaseSearch(supabase)
  const graph = createGraphSearch()
  return {
    async searchItems(userId, term) {
      await ensureGraphUser(userId)
      return graph.searchItems(userId, term)
    },
  }
}
