import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createGraphSubtree } from "./neo4j"
import { createSupabaseSubtree, type SubtreeSupabase } from "./supabase"
import type { SubtreeData } from "./types"

export type { SubtreeData, SubtreeResult } from "./types"

/** Picks the subtree reads by `DATA_BACKEND`. The Supabase client is used only in supabase mode. */
export function getSubtreeData(supabase: SubtreeSupabase): SubtreeData {
  if (getDataBackend() !== "neo4j") return createSupabaseSubtree(supabase)
  const graph = createGraphSubtree()
  return {
    async loadSubtree(userId, rootIds) {
      await ensureGraphUser(userId)
      return graph.loadSubtree(userId, rootIds)
    },
    async countCollectionItems(userId, rootIds) {
      await ensureGraphUser(userId)
      return graph.countCollectionItems(userId, rootIds)
    },
  }
}
