import type { SupabaseClient } from "@supabase/supabase-js"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createGraphRootBoxes } from "./neo4j"
import { createSupabaseRootBoxes } from "./supabase"
import type { RootBoxesData } from "./types"

export type { RootBoxesData } from "./types"

/**
 * The slice's entry point. Callers pass the Supabase client they already
 * have; it is used only in supabase mode.
 */
export function getRootBoxesData(supabase: SupabaseClient): RootBoxesData {
  if (getDataBackend() !== "neo4j") return createSupabaseRootBoxes(supabase)
  const graph = createGraphRootBoxes()
  return {
    async listRootBoxes(userId) {
      await ensureGraphUser(userId)
      return graph.listRootBoxes(userId)
    },
  }
}
