import type { SupabaseClient } from "@supabase/supabase-js"
import { countChildBoxesByParent, countDescendantsById } from "@/lib/sharing/box-editor"
import type { Box } from "@/lib/types"
import type { BoxRow, DashboardData, FolderBoxes, ItemRow, TagRow } from "./types"

/** The embedded select the dashboard uses for items: photos and tags in one request. */
export const ITEM_WITH_EMBEDS_SELECT = `
        *,
        photos (*),
        item_tags (
          tag:tags (*)
        )
      `

/**
 * Today's dashboard queries, moved here unchanged. Used by the browser in
 * supabase mode (RLS applies through the signed-in client) and by the server
 * render.
 */
export function createSupabaseDashboard(supabase: SupabaseClient): DashboardData {
  return {
    async loadRoot(userId) {
      // Errors are ignored here as they always were in the server render: an empty dashboard
      // renders and the browser queries retry.
      const [{ data: boxes }, { data: items }, { data: tags }, { data: tree }] = await Promise.all([
        supabase
          .from("boxes")
          .select("*")
          .eq("user_id", userId)
          .is("parent_box_id", null)
          .order("position", { ascending: true }),
        supabase
          .from("items")
          .select(ITEM_WITH_EMBEDS_SELECT)
          .eq("user_id", userId)
          .eq("is_wishlist", false)
          .is("box_id", null)
          .order("position", { ascending: true }),
        supabase.from("tags").select("*").eq("user_id", userId),
        supabase.from("boxes").select("id, parent_box_id").eq("user_id", userId),
      ])
      return {
        boxes: (boxes ?? []) as BoxRow[],
        items: (items ?? []) as ItemRow[],
        tags: (tags ?? []) as TagRow[],
        descendantCounts: countDescendantsById(tree ?? []),
        childBoxCounts: countChildBoxesByParent(tree ?? []),
      }
    },

    async listFolderBoxes(userId, parentBoxId): Promise<FolderBoxes> {
      let query = supabase.from("boxes").select("*").eq("user_id", userId)
      if (parentBoxId) {
        query = query.eq("parent_box_id", parentBoxId)
      } else {
        query = query.is("parent_box_id", null)
      }
      const [folder, tree] = await Promise.all([
        query.order("position", { ascending: true }),
        supabase.from("boxes").select("id, parent_box_id").eq("user_id", userId),
      ])
      if (folder.error) throw folder.error
      if (tree.error) throw tree.error
      return {
        boxes: (folder.data ?? []) as BoxRow[],
        descendantCounts: countDescendantsById(tree.data ?? []),
        childBoxCounts: countChildBoxesByParent(tree.data ?? []),
      }
    },

    async listFolderItems(userId, boxId, search) {
      let query = supabase
        .from("items")
        .select(ITEM_WITH_EMBEDS_SELECT)
        .eq("user_id", userId)
        .eq("is_wishlist", false)
      if (boxId) {
        query = query.eq("box_id", boxId)
      } else {
        query = query.is("box_id", null)
      }
      if (search) {
        query = query.or(`name.ilike.%${search}%,description.ilike.%${search}%`)
      }
      const { data, error } = await query.order("position", { ascending: true })
      if (error) throw error
      return (data ?? []) as ItemRow[]
    },

    async listWishlistForBox(userId, boxId) {
      const { data, error } = await supabase
        .from("items")
        .select(ITEM_WITH_EMBEDS_SELECT)
        .eq("user_id", userId)
        .eq("is_wishlist", true)
        .eq("wishlist_target_box_id", boxId)
        .order("created_at", { ascending: false })
      if (error) throw error
      return (data ?? []) as ItemRow[]
    },

    async listTags(userId) {
      const { data, error } = await supabase.from("tags").select("*").eq("user_id", userId)
      if (error) throw error
      return (data ?? []) as TagRow[]
    },

    async getBoxPath(_userId, boxId) {
      return (await loadBoxPathFromSupabase(supabase, boxId)) ?? []
    },
  }
}

/**
 * The breadcrumb chain as the browser has always loaded it: one request per
 * level, walking up through `parent_box_id` (RLS decides what is visible).
 * Returns null when `shouldStop` turns true between levels, so a superseded
 * load can bail out without publishing a stale chain.
 */
export async function loadBoxPathFromSupabase(
  supabase: SupabaseClient,
  boxId: string | null,
  shouldStop: () => boolean = () => false
): Promise<Box[] | null> {
  const boxes: Box[] = []
  let currentId: string | null = boxId

  while (currentId) {
    const { data } = (await supabase
      .from("boxes")
      .select("*")
      .eq("id", currentId)
      .single()) as { data: Box | null }
    if (shouldStop()) return null

    if (data) {
      boxes.unshift(data)
      currentId = data.parent_box_id || null
    } else {
      break
    }
  }
  return boxes
}
