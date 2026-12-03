import { mapBox, mapTag } from "../../lib/graph/mappers"
import {
  countChildBoxesByParent,
  countDescendantsById,
  normalizeBox,
  type BoxTreeRow,
} from "../../lib/sharing/box-editor"
import { loadDashboardRootData } from "../../lib/services/dashboard/load-dashboard-root"
import type { Box, Item, Tag } from "../../lib/types"
import { sortTagsByColorThenName } from "../../lib/utils"
import { defineScenario } from "../lib/scenario"
import {
  assertNotTruncated,
  CYPHER_ITEM_MAP,
  itemFingerprint,
  itemsFromGraph,
  itemsFromSql,
  SQL_ITEM_WITH_EMBEDS,
  type LoadedItem,
} from "./items-shared"

/** The props the scenario compares: the box tree and seed fields are left out. */
type RootData = Omit<Awaited<ReturnType<typeof loadDashboardRootData>>, "boxTree" | "serverRenderedAt" | "loadFailed">
type Supabase = Parameters<typeof loadDashboardRootData>[0]

interface Expected {
  boxes: number
  rootBoxes: number
  rootItems: number
  tags: number
}

/** The post-processing `loadDashboardRootData` does on its four result sets, applied to rows from one statement. */
function assemble(
  rootBoxes: Record<string, unknown>[],
  rootItems: LoadedItem[],
  tags: Record<string, unknown>[],
  tree: BoxTreeRow[]
): RootData {
  const descendantCounts = countDescendantsById(tree)
  return {
    initialBoxes: rootBoxes.map((box) => normalizeBox(box as { id: string }, descendantCounts)) as unknown as Box[],
    initialItems: rootItems as unknown as Item[],
    initialTags: sortTagsByColorThenName(tags as unknown as Tag[]),
    descendantCounts,
    childBoxCounts: countChildBoxesByParent(tree),
  }
}

function sortedEntries(record: Record<string, number>): [string, number][] {
  return Object.keys(record)
    .sort()
    .map((key) => [key, record[key]])
}

export default defineScenario<Expected, RootData>({
  name: "items-dashboard-root",
  title: "Dashboard root load: top-level boxes, loose items with embeds, tags, whole box tree",
  notes:
    "App path: loadDashboardRootData (lib/services/dashboard/load-dashboard-root.ts), four parallel PostgREST calls including `boxes(id, parent_box_id)` for the whole tree, then descendant and child counts in JS. SQL and Cypher fetch the same four sets in one statement and run the same JS counting. PostgREST silently stops at 1000 rows, so once the tree or the loose items pass 1000 the app's answer is wrong (reported as FAILS).",
  async setup(ctx) {
    const rows = await ctx.sql<Expected>(
      `SELECT
         (SELECT count(*)::int FROM public.boxes WHERE user_id = $1) AS boxes,
         (SELECT count(*)::int FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL) AS "rootBoxes",
         (SELECT count(*)::int FROM public.items WHERE user_id = $1 AND box_id IS NULL AND NOT is_wishlist) AS "rootItems",
         (SELECT count(*)::int FROM public.tags WHERE user_id = $1) AS tags`,
      [ctx.focusUserId]
    )
    return rows[0]
  },
  contenders: {
    async app(ctx, expected) {
      const data = await loadDashboardRootData(ctx.supabase as unknown as Supabase, ctx.focusUserId)
      assertNotTruncated("box tree", Object.keys(data.descendantCounts).length, expected.boxes)
      assertNotTruncated("top-level boxes", data.initialBoxes.length, expected.rootBoxes)
      assertNotTruncated("loose items", data.initialItems.length, expected.rootItems)
      assertNotTruncated("tags", data.initialTags.length, expected.tags)
      return data
    },
    async sql(ctx) {
      const rows = await ctx.sql<{
        boxes: Record<string, unknown>[]
        items: { item: Record<string, unknown> }[]
        tags: Record<string, unknown>[]
        tree: BoxTreeRow[]
      }>(
        `SELECT
           coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.position) FROM public.boxes b WHERE b.user_id = $1 AND b.parent_box_id IS NULL), '[]'::jsonb) AS boxes,
           coalesce((SELECT jsonb_agg(jsonb_build_object('item', ${SQL_ITEM_WITH_EMBEDS}) ORDER BY i.position)
                     FROM public.items i WHERE i.user_id = $1 AND NOT i.is_wishlist AND i.box_id IS NULL), '[]'::jsonb) AS items,
           coalesce((SELECT jsonb_agg(to_jsonb(t)) FROM public.tags t WHERE t.user_id = $1), '[]'::jsonb) AS tags,
           coalesce((SELECT jsonb_agg(jsonb_build_object('id', b.id, 'parent_box_id', b.parent_box_id)) FROM public.boxes b WHERE b.user_id = $1), '[]'::jsonb) AS tree`,
        [ctx.focusUserId]
      )
      const row = rows[0]
      return assemble(row.boxes, itemsFromSql(row.items), row.tags, row.tree)
    },
    async cypher(ctx) {
      const rows = await ctx.cypher(
        `MATCH (u:User {id: $userId})
         RETURN
           COLLECT { MATCH (u)-[:ROOT_BOX]->(b:Box) RETURN b ORDER BY b.position } AS boxes,
           COLLECT { MATCH (u)-[:ROOT_ITEM]->(i:Item) RETURN ${CYPHER_ITEM_MAP} AS row ORDER BY i.position } AS items,
           COLLECT { MATCH (u)-[:OWNS]->(t:Tag) RETURN t } AS tags,
           COLLECT { MATCH (u)-[:OWNS]->(b:Box) RETURN {id: b.id, parent_box_id: head(COLLECT { MATCH (b)-[:CHILD_OF]->(p:Box) RETURN p.id })} AS node } AS tree`,
        { userId: ctx.focusUserId }
      )
      const row = rows[0]
      if (!row) throw new Error("focus user missing from the graph")
      return assemble(
        (row.boxes as unknown[]).map((box) => mapBox(box, null)),
        itemsFromGraph(row.items as unknown[]),
        (row.tags as unknown[]).map(mapTag),
        (row.tree as { id: string; parent_box_id: string | null }[]).map((node) => ({
          id: node.id,
          parent_box_id: node.parent_box_id ?? null,
        }))
      )
    },
  },
  normalize: (data) => ({
    // Sorted by id: sibling positions may tie, and then the order is unspecified on both backends.
    boxes: data.initialBoxes
      .map((box) => {
        const row = box as unknown as Record<string, unknown>
        return [
          box.id,
          row.parent_box_id ?? null,
          row.name,
          row.description ?? null,
          row.position ?? null,
          row.collection_visibility,
          row.share_financials,
          row.wishlist_visibility,
          row.descendant_count,
        ]
      })
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    items: itemFingerprint(data.initialItems as unknown as LoadedItem[]),
    tags: data.initialTags
      .map((tag) => [tag.id, tag.name, tag.color])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    descendantCounts: sortedEntries(data.descendantCounts),
    childBoxCounts: sortedEntries(data.childBoxCounts),
  }),
})
