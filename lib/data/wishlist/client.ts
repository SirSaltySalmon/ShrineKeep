import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import { listSupabaseWishlistItems } from "./supabase"
import type { WishlistItemRow } from "./types"

export const WISHLIST_ITEMS_ROUTE = "/api/data/wishlist/items"

/**
 * The wishlist page's item list: the signed-in user's wishlist items with
 * photos and tags, newest first. `null` when nobody is signed in.
 *
 * Supabase mode: today's browser query. Neo4j mode: the browser cannot reach
 * the graph, so one call to `/api/data/wishlist/items`, which answers with the
 * same rows for the session's user.
 */
export async function loadWishlistItemRows(supabase: SupabaseClient): Promise<WishlistItemRow[] | null> {
  if (getClientDataBackend() === "neo4j") {
    const res = await fetch(WISHLIST_ITEMS_ROUTE, { cache: "no-store" })
    if (res.status === 401) return null
    if (!res.ok) {
      let message = "Failed to load wishlist"
      try {
        const body = (await res.json()) as { error?: unknown }
        if (typeof body.error === "string") message = body.error
      } catch {
        /* keep the generic message */
      }
      throw new Error(message)
    }
    return (await res.json()) as WishlistItemRow[]
  }

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return null
  return listSupabaseWishlistItems(supabase, user.id)
}
