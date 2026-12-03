import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { supabaseCopySource } from "@/lib/data/copy/supabase"
import type { SubtreeData } from "./types"

export type SubtreeSupabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/** Today's queries, moved here unchanged from `app/api/boxes/subtree/route.ts`. */
export function createSupabaseSubtree(supabase: SubtreeSupabase): SubtreeData {
  return {
    async loadSubtree(userId, rootIds) {
      const allBoxIds = new Set<string>(rootIds)
      let currentLevel = [...rootIds]

      while (currentLevel.length > 0) {
        const { data: children } = await supabase
          .from("boxes")
          .select("id")
          .in("parent_box_id", currentLevel)
          .eq("user_id", userId)

        if (!children?.length) break
        currentLevel = children.map((c) => c.id)
        currentLevel.forEach((id) => allBoxIds.add(id))
      }

      const idList = Array.from(allBoxIds)

      const { data: boxes, error: boxesError } = await supabase
        .from("boxes")
        .select("*")
        .in("id", idList)
        .eq("user_id", userId)
        .order("position", { ascending: true })

      if (boxesError) throw boxesError

      const { data: items, error: itemsError } = await supabase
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
        .in("box_id", idList)
        .eq("user_id", userId)
        .order("position", { ascending: true })

      if (itemsError) throw itemsError

      // Fetch value_history for all items
      const itemIds = (items ?? []).map((item: { id: string }) => item.id)
      const valueHistoryMap = new Map<string, Array<{ value: number; recorded_at: string }>>()

      if (itemIds.length > 0) {
        const { data: valueHistory, error: historyError } = await supabase
          .from("value_history")
          .select("item_id, value, recorded_at")
          .in("item_id", itemIds)
          .order("recorded_at", { ascending: true })

        if (historyError) throw historyError

        // Group value_history by item_id
        for (const record of valueHistory ?? []) {
          if (!valueHistoryMap.has(record.item_id)) {
            valueHistoryMap.set(record.item_id, [])
          }
          valueHistoryMap.get(record.item_id)!.push({
            value: Number(record.value),
            recorded_at: record.recorded_at,
          })
        }
      }

      // Attach value_history to items
      const itemsWithHistory = (items ?? []).map((item: { id: string }) => ({
        ...item,
        value_history: valueHistoryMap.get(item.id) ?? [],
      }))

      return { boxes: boxes ?? [], items: itemsWithHistory }
    },

    countCollectionItems(userId, rootIds) {
      // Straight to the Supabase implementation: the helper in lib/api/copy-expand follows DATA_BACKEND, and this is the Supabase side.
      return supabaseCopySource(supabase).countCollectionItems(userId, rootIds)
    },
  }
}
