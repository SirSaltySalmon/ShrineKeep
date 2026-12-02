import type { SupabaseClient } from "@supabase/supabase-js"
import type { ItemRow, SearchData, TagRow } from "./types"

/**
 * Today's search page queries, moved here unchanged from
 * `app/dashboard/search/search-results-client.tsx`. In the browser they run
 * through the signed-in client, so RLS applies.
 */
export function createSupabaseSearch(supabase: SupabaseClient): SearchData {
  return {
    async searchItems(userId, term) {
      let query = supabase
        .from("items")
        .select(
          `
        *,
        photos (*),
        item_tags (
          tag:tags (*)
        )
      `
        )
        .eq("user_id", userId)
        .eq("is_wishlist", false)

      const queryText = (term || "").trim()
      if (queryText) {
        query = query.or(`name.ilike.%${queryText}%,description.ilike.%${queryText}%`)
      }
      const { data, error } = await query.order("position", { ascending: true })
      if (error) throw error
      return (data ?? []) as ItemRow[]
    },
  }
}

/** The tags query of the filter panel, unchanged. Errors were always ignored: the panel just shows no tags. */
export async function listTagsFromSupabase(supabase: SupabaseClient, userId: string): Promise<TagRow[]> {
  const { data } = await supabase.from("tags").select("*").eq("user_id", userId)
  return (data ?? []) as TagRow[]
}
