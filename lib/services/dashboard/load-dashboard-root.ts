import type { SupabaseClient } from "@supabase/supabase-js"
import { normalizeBox } from "@/lib/sharing/box-editor"
import { normalizeItem, sortTagsByColorThenName } from "@/lib/utils"
import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDashboardData, type DashboardRoot } from "@/lib/data/dashboard"
import { buildBoxTree, type BoxTree } from "@/lib/dashboard/box-tree"
import type { Box, Item, Tag } from "@/lib/types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export interface DashboardRootData {
  initialBoxes: Box[]
  initialItems: Item[]
  initialTags: Tag[]
  descendantCounts: Record<string, number>
  /** Direct child-box counts for the whole tree, so a box's skeleton can be sized before it loads. */
  childBoxCounts: Record<string, number>
  /**
   * The owner's whole box tree, normalized, for the browser to derive every
   * folder from. Null only when it is over `BOX_TREE_MAX_BOXES` (the browser
   * then reads folder by folder). Undefined when it was not read (the load
   * failed): the browser reads it itself.
   */
  boxTree?: BoxTree | null
  /**
   * When this data was read (`Date.now()` on the server). The browser seeds its
   * cache with it as the time the data was fetched, so a newer cached entry
   * wins and an older one is replaced.
   */
  serverRenderedAt: number
  /** The read failed and the props are empty, not the owner's: the browser must read for itself. */
  loadFailed: boolean
}

export async function loadDashboardRootData(supabase: Supabase, userId: string): Promise<DashboardRootData> {
  // Taken before the reads: whatever they return is at least this fresh.
  const serverRenderedAt = Date.now()
  const data = getDashboardData(supabase as unknown as SupabaseClient)
  // Supabase: three parallel reads (the paged box tree, root items, tags). Neo4j: the root
  // statement and the tree statement side by side. A failed read renders an empty dashboard,
  // flagged so the browser reads everything again instead of trusting it.
  let loadFailed = false
  const root = await data.loadRoot(userId).catch((error: unknown): DashboardRoot => {
    console.error("Error loading dashboard root:", error)
    loadFailed = true
    return { boxes: [], items: [], tags: [], descendantCounts: {}, childBoxCounts: { root: 0 } }
  })
  const treeRows = root.boxTree
  const descendantCounts = root.descendantCounts

  return {
    initialBoxes: root.boxes.map((box) => normalizeBox(box, descendantCounts)),
    initialItems: root.items.map(normalizeItem) as unknown as Item[],
    initialTags: sortTagsByColorThenName(root.tags),
    descendantCounts,
    childBoxCounts: root.childBoxCounts,
    boxTree: treeRows ? buildBoxTree(treeRows.boxes, treeRows.revision) : treeRows,
    serverRenderedAt,
    loadFailed,
  }
}
