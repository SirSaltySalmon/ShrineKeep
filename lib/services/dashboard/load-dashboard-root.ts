import type { SupabaseClient } from "@supabase/supabase-js"
import { normalizeBox } from "@/lib/sharing/box-editor"
import { normalizeItem, sortTagsByColorThenName } from "@/lib/utils"
import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDashboardData, type DashboardRoot } from "@/lib/data/dashboard"
import type { Box, Item, Tag } from "@/lib/types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export async function loadDashboardRootData(supabase: Supabase, userId: string): Promise<{
  initialBoxes: Box[]
  initialItems: Item[]
  initialTags: Tag[]
  descendantCounts: Record<string, number>
  /** Direct child-box counts for the whole tree, so a box's skeleton can be sized before it loads. */
  childBoxCounts: Record<string, number>
}> {
  // Supabase: four parallel PostgREST reads. Neo4j: one statement, counts computed in Cypher.
  // A failed read renders an empty dashboard (the browser queries then retry), as the
  // Supabase reads always did by ignoring their errors.
  const root = await getDashboardData(supabase as unknown as SupabaseClient)
    .loadRoot(userId)
    .catch((error: unknown): DashboardRoot => {
      console.error("Error loading dashboard root:", error)
      return { boxes: [], items: [], tags: [], descendantCounts: {}, childBoxCounts: { root: 0 } }
    })
  const descendantCounts = root.descendantCounts

  return {
    initialBoxes: root.boxes.map((box) => normalizeBox(box, descendantCounts)),
    initialItems: root.items.map(normalizeItem) as unknown as Item[],
    initialTags: sortTagsByColorThenName(root.tags),
    descendantCounts,
    childBoxCounts: root.childBoxCounts,
  }
}
