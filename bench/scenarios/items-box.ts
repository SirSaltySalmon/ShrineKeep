import { ITEM_WITH_EMBEDS_RETURN } from "../../lib/graph/mappers"
import { filterItemsByIncludeTags } from "../../lib/tag-quick-filter"
import { normalizeItem } from "../../lib/utils"
import { defineScenario, type BenchContext } from "../lib/scenario"
import {
  assertNotTruncated,
  ITEM_EMBED_SELECT,
  itemFingerprint,
  itemsFromGraph,
  itemsFromSql,
  SQL_ITEM_WITH_EMBEDS,
  type LoadedItem,
} from "./items-shared"

interface BoxParams {
  boxId: string
  /** Collection items in the box, to catch a PostgREST row cap. */
  expected: number
  /** The two tags most used in the box (tag-filter scenario). */
  tagIds: string[]
}

/** The focus user's box holding the most collection items, and its two most used tags. */
async function busiestBox(ctx: BenchContext): Promise<BoxParams> {
  const boxes = await ctx.sql<{ id: string; n: number }>(
    `SELECT box_id AS id, count(*)::int AS n FROM public.items
     WHERE user_id = $1 AND NOT is_wishlist AND box_id IS NOT NULL
     GROUP BY box_id ORDER BY n DESC, box_id LIMIT 1`,
    [ctx.focusUserId]
  )
  if (!boxes[0]) throw new Error("setup: the focus user has no collection item in a box")
  const tags = await ctx.sql<{ id: string }>(
    `SELECT it.tag_id AS id FROM public.items i JOIN public.item_tags it ON it.item_id = i.id
     WHERE i.user_id = $1 AND NOT i.is_wishlist AND i.box_id = $2
     GROUP BY it.tag_id ORDER BY count(*) DESC, it.tag_id LIMIT 2`,
    [ctx.focusUserId, boxes[0].id]
  )
  if (tags.length === 0) throw new Error("setup: the busiest box has no tagged item, so the tag filter would not apply")
  return { boxId: boxes[0].id, expected: boxes[0].n, tagIds: tags.map((tag) => tag.id) }
}

/** The dashboard grid's `itemsQuery` for one box (lib/hooks/use-dashboard-data.ts). */
async function appBoxItems(ctx: BenchContext, { boxId, expected }: BoxParams): Promise<LoadedItem[]> {
  const { data, error } = await ctx.supabase
    .from("items")
    .select(ITEM_EMBED_SELECT)
    .eq("user_id", ctx.focusUserId)
    .eq("is_wishlist", false)
    .eq("box_id", boxId)
    .order("position", { ascending: true })
  if (error) throw error
  assertNotTruncated("box items", (data ?? []).length, expected)
  return (data ?? []).map((row) => normalizeItem(row as Record<string, unknown>) as unknown as LoadedItem)
}

const boxItems = defineScenario<BoxParams, LoadedItem[]>({
  name: "items-box-embeds",
  title: "Items of one box with photos and tags (the box with the most items)",
  notes:
    "App path: one PostgREST call, select `*, photos (*), item_tags ( tag:tags (*) )` filtered by box, as the dashboard grid's itemsQuery does. SQL builds the same embeds with correlated jsonb_agg; Cypher uses COLLECT {} subqueries (ITEM_WITH_EMBEDS_RETURN).",
  setup: busiestBox,
  contenders: {
    app: appBoxItems,
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ item: Record<string, unknown> }>(
        `SELECT ${SQL_ITEM_WITH_EMBEDS} AS item FROM public.items i
         WHERE i.user_id = $1 AND NOT i.is_wishlist AND i.box_id = $2 ORDER BY i.position`,
        [ctx.focusUserId, boxId]
      )
      return itemsFromSql(rows)
    },
    async cypher(ctx, { boxId }) {
      const rows = await ctx.cypher(
        `MATCH (:Box {id: $boxId, user_id: $userId})<-[:IN_BOX]-(i:Item)
         WHERE i.user_id = $userId AND NOT i.is_wishlist
         ${ITEM_WITH_EMBEDS_RETURN}
         ORDER BY i.position`,
        { boxId, userId: ctx.focusUserId }
      )
      return itemsFromGraph(rows)
    },
  },
  normalize: itemFingerprint,
})

const boxTagFilter = defineScenario<BoxParams, LoadedItem[]>({
  name: "items-tag-filter-box",
  title: "Items of one box carrying any of two tags (dashboard tag chips)",
  notes:
    "App path: loads every item of the box with embeds (itemsQuery) and filters in the browser with filterItemsByIncludeTags (lib/tag-quick-filter.ts). SQL and Cypher filter in the database with EXISTS on the tag link. The two tags are the box's most used ones, so the app filter always applies.",
  setup: busiestBox,
  contenders: {
    async app(ctx, params) {
      return filterItemsByIncludeTags(await appBoxItems(ctx, params), params.tagIds)
    },
    async sql(ctx, { boxId, tagIds }) {
      const rows = await ctx.sql<{ item: Record<string, unknown> }>(
        `SELECT ${SQL_ITEM_WITH_EMBEDS} AS item FROM public.items i
         WHERE i.user_id = $1 AND NOT i.is_wishlist AND i.box_id = $2
           AND EXISTS (SELECT 1 FROM public.item_tags it WHERE it.item_id = i.id AND it.tag_id = ANY($3::uuid[]))
         ORDER BY i.position`,
        [ctx.focusUserId, boxId, tagIds]
      )
      return itemsFromSql(rows)
    },
    async cypher(ctx, { boxId, tagIds }) {
      const rows = await ctx.cypher(
        `MATCH (:Box {id: $boxId, user_id: $userId})<-[:IN_BOX]-(i:Item)
         WHERE i.user_id = $userId AND NOT i.is_wishlist
           AND EXISTS { MATCH (i)-[:TAGGED]->(t:Tag) WHERE t.id IN $tagIds }
         ${ITEM_WITH_EMBEDS_RETURN}
         ORDER BY i.position`,
        { boxId, tagIds, userId: ctx.focusUserId }
      )
      return itemsFromGraph(rows)
    },
  },
  normalize: itemFingerprint,
})

const scenarios = [boxItems, boxTagFilter]
export default scenarios
