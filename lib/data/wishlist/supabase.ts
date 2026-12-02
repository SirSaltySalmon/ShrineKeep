import type { SupabaseClient } from "@supabase/supabase-js"
import type {
  CollectionContextRow,
  ServerSupabase,
  WishlistContextRow,
  WishlistData,
  WishlistItemRow,
} from "./types"

/*
 * Today's queries, moved here unchanged from `app/wishlist/wishlist-client.tsx`,
 * `app/api/agent/collection-context/route.ts` and `app/api/agent/wishlist-context/route.ts`.
 * RLS and the explicit `user_id` filters scope every read to the signed-in user.
 */

/** The wishlist page's browser read (the browser client, so RLS applies). */
export async function listSupabaseWishlistItems(supabase: SupabaseClient, userId: string): Promise<WishlistItemRow[]> {
  const { data, error } = await supabase
    .from("items")
    .select(`
          *,
          photos (*),
          item_tags (
            tag:tags (*)
          )
        `)
    .eq("user_id", userId)
    .eq("is_wishlist", true)
    .order("created_at", { ascending: false })

  if (error) throw error
  return (data || []) as WishlistItemRow[]
}

async function getSubtreeIds(supabase: ServerSupabase, userId: string, boxId: string): Promise<string[]> {
  const ids = new Set<string>([boxId])
  let level = [boxId]

  while (level.length > 0) {
    const { data, error } = await supabase
      .from("boxes")
      .select("id")
      .eq("user_id", userId)
      .in("parent_box_id", level)
    if (error) throw error
    level = (data ?? []).map((row) => row.id).filter((id) => !ids.has(id))
    level.forEach((id) => ids.add(id))
  }

  return Array.from(ids)
}

export function createSupabaseWishlistData(supabase: ServerSupabase): WishlistData {
  return {
    listWishlistItems: (userId) => listSupabaseWishlistItems(supabase as unknown as SupabaseClient, userId),

    async resolveCollectionItems(userId, itemIds) {
      const { data, error } = await supabase
        .from("items")
        .select("id, name, description, current_value, acquisition_price, updated_at, item_tags(tag:tags(id, name))")
        .eq("user_id", userId)
        .eq("is_wishlist", false)
        .in("id", itemIds)
      if (error) throw error
      return (data ?? []) as unknown as CollectionContextRow[]
    },

    async pageCollectionItems(userId, { boxId, includeDescendants, offset, limit }) {
      let boxIds: string[] | null = null
      if (boxId) {
        boxIds = includeDescendants ? await getSubtreeIds(supabase, userId, boxId) : [boxId]
      }

      let query = supabase
        .from("items")
        .select("id, name, description, current_value, acquisition_price, updated_at, item_tags(tag:tags(id, name))", {
          count: "exact",
        })
        .eq("user_id", userId)
        .eq("is_wishlist", false)

      if (boxIds) {
        query = boxIds.length === 1 ? query.eq("box_id", boxIds[0]) : query.in("box_id", boxIds)
      } else if (!includeDescendants) {
        query = query.is("box_id", null)
      }

      const { data, count, error } = await query
        .order("position", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + limit - 1)
      if (error) throw error
      return { rows: (data ?? []) as unknown as CollectionContextRow[], total: count ?? 0 }
    },

    async readWishlistContext(userId, { itemIds, all, boxId, offset, limit }) {
      let query = supabase
        .from("items")
        .select("id, name, description, expected_price, current_value, updated_at, wishlist_target_box_id, item_tags(tag:tags(id, name))", {
          count: "exact",
        })
        .eq("user_id", userId)
        .eq("is_wishlist", true)

      if (itemIds) {
        query = query.in("id", itemIds)
      } else if (!all) {
        query = boxId
          ? query.eq("wishlist_target_box_id", boxId)
          : query.is("wishlist_target_box_id", null)
      }

      const { data, count, error } = itemIds
        ? await query
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
        : await query
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(offset, offset + limit - 1)
      if (error) throw error

      const rows = (data ?? []) as unknown as WishlistContextRow[]
      const boxIds = Array.from(
        new Set(
          rows
            .map((row) => row.wishlist_target_box_id)
            .filter((id): id is string => typeof id === "string" && id.length > 0)
        )
      )
      const boxNames: Record<string, string> = {}
      if (boxIds.length > 0) {
        const { data: boxes, error: boxesError } = await supabase
          .from("boxes")
          .select("id, name")
          .eq("user_id", userId)
          .in("id", boxIds)
        if (boxesError) throw boxesError
        for (const box of boxes ?? []) boxNames[box.id] = box.name
      }

      return { rows, total: itemIds ? rows.length : (count ?? 0), boxNames }
    },
  }
}
