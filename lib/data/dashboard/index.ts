import type { SupabaseClient } from "@supabase/supabase-js"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createGraphDashboard } from "./neo4j"
import { createSupabaseDashboard } from "./supabase"
import type { DashboardData } from "./types"

export type { DashboardData, DashboardRoot, FolderBoxes, ItemRow } from "./types"

/**
 * Server-side entry point for the owner's dashboard reads. Callers pass the
 * Supabase client they already have; it is used only in supabase mode.
 */
export function getDashboardData(supabase: SupabaseClient): DashboardData {
  if (getDataBackend() !== "neo4j") return createSupabaseDashboard(supabase)
  const graph = createGraphDashboard()
  return {
    async loadRoot(userId) {
      await ensureGraphUser(userId)
      // The root statement and the tree read, side by side: two statements, one round trip of wait.
      // A failed tree read does not fail the root: the tree is left out and the browser reads it.
      const [root, tree] = await Promise.all([
        graph.loadRoot(userId),
        graph.loadBoxTree(userId).catch((error: unknown) => {
          console.error("Error loading dashboard box tree:", error)
          return undefined
        }),
      ])
      if (!tree || tree.status === "unchanged") return root
      return { ...root, boxTree: tree.status === "ok" ? { revision: tree.revision, boxes: tree.boxes } : null }
    },
    async listFolderBoxes(userId, parentBoxId) {
      await ensureGraphUser(userId)
      return graph.listFolderBoxes(userId, parentBoxId)
    },
    async listFolderItems(userId, boxId, search) {
      await ensureGraphUser(userId)
      return graph.listFolderItems(userId, boxId, search)
    },
    async listWishlistForBox(userId, boxId) {
      await ensureGraphUser(userId)
      return graph.listWishlistForBox(userId, boxId)
    },
    async listTags(userId) {
      await ensureGraphUser(userId)
      return graph.listTags(userId)
    },
    async getBoxPath(userId, boxId) {
      await ensureGraphUser(userId)
      return graph.getBoxPath(userId, boxId)
    },
    async loadBoxTree(userId, haveRevision) {
      await ensureGraphUser(userId)
      return graph.loadBoxTree(userId, haveRevision)
    },
  }
}
