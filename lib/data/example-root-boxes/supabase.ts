import type { SupabaseClient } from "@supabase/supabase-js"
import type { Box } from "@/lib/types"
import type { RootBoxesData } from "./types"

export function createSupabaseRootBoxes(supabase: SupabaseClient): RootBoxesData {
  return {
    async listRootBoxes(userId) {
      const { data, error } = await supabase
        .from("boxes")
        .select("*")
        .eq("user_id", userId)
        .is("parent_box_id", null)
        .order("position", { ascending: true })
        .order("id", { ascending: true })
      if (error) throw error
      return (data ?? []) as Box[]
    },
  }
}
