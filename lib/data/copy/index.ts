import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { neo4jCopySource } from "./neo4j"
import { supabaseCopySource } from "./supabase"
import type { CopySource } from "./types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * The reads behind copy and paste for the configured backend. In neo4j mode
 * every call first makes sure the acting user has a graph node.
 */
export function getCopySource(supabase: Supabase): CopySource {
  if (getDataBackend() !== "neo4j") return supabaseCopySource(supabase)
  return {
    async loadItems(userId, ids) {
      await ensureGraphUser(userId)
      return neo4jCopySource.loadItems(userId, ids)
    },
    async loadTrees(userId, rootIds) {
      await ensureGraphUser(userId)
      return neo4jCopySource.loadTrees(userId, rootIds)
    },
    async countCollectionItems(userId, rootIds) {
      await ensureGraphUser(userId)
      return neo4jCopySource.countCollectionItems(userId, rootIds)
    },
  }
}

export type { CopySource } from "./types"
