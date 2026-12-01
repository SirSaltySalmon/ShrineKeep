import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createGraphWishlistData } from "./neo4j"
import { createSupabaseWishlistData } from "./supabase"
import type { ServerSupabase, WishlistData } from "./types"

export type {
  CollectionContextPage,
  CollectionContextPageScope,
  CollectionContextRow,
  ContextTagLink,
  WishlistContextPage,
  WishlistContextRow,
  WishlistContextScope,
  WishlistData,
  WishlistItemRow,
} from "./types"
export { isUuid } from "./types"

/**
 * Server-side entry point for the wishlist page's item list and the agent
 * context reads. The Supabase client is the session's and is used only in
 * supabase mode; neo4j mode calls `ensureGraphUser` before any graph query.
 */
export function getWishlistData(supabase: ServerSupabase): WishlistData {
  if (getDataBackend() !== "neo4j") return createSupabaseWishlistData(supabase)
  const graph = createGraphWishlistData()
  return {
    async listWishlistItems(userId) {
      await ensureGraphUser(userId)
      return graph.listWishlistItems(userId)
    },
    async resolveCollectionItems(userId, itemIds) {
      await ensureGraphUser(userId)
      return graph.resolveCollectionItems(userId, itemIds)
    },
    async pageCollectionItems(userId, scope) {
      await ensureGraphUser(userId)
      return graph.pageCollectionItems(userId, scope)
    },
    async readWishlistContext(userId, scope) {
      await ensureGraphUser(userId)
      return graph.readWishlistContext(userId, scope)
    },
  }
}
