import { loadBoxSparklines } from "../../lib/services/boxes/load-box-sparklines"
import { loadBoxStatsSeries, ROOT_STATS_SCOPE } from "../../lib/services/boxes/load-box-stats"
import { buildBoxSparkline, BOX_SPARKLINE_MAX_BOXES, type BoxSparklineSeries } from "../../lib/stats/box-sparkline"
import type { BoxStatsSeries } from "../../lib/stats/box-stats-series"
import { defineScenario } from "../lib/scenario"
import {
  busiestTopLevelBox,
  cents,
  CYPHER_STATS_ITEM_FIELDS,
  fixedToday,
  SQL_STATS_ITEM_COLUMNS,
  statsFingerprint,
  statsFromRows,
  statsRowsFromGraph,
  type StatsItemRow,
} from "./items-shared"

type Supabase = Parameters<typeof loadBoxStatsSeries>[0]

const APP_NOTES =
  "loadBoxStatsSeries (lib/services/boxes/load-box-stats.ts) pages through PostgREST 1000 rows at a time: the box tree, then the items of the boxes in scope (100 box ids per request), then their value history (100 item ids per request, 4 requests in flight). SQL and Cypher load the same items and value history in one statement. Every contender then runs buildBoxStats (lib/stats/box-stats-series.ts), which is inside the timing. buildBoxStats is O(items x distinct days): for the whole collection at scale m it alone takes about 4.6 s against about 0.3 s of loading, so on big scopes these timings measure that computation more than the database."

interface BoxParams {
  boxId: string
  today: string
}

const boxSubtree = defineScenario<BoxParams, BoxStatsSeries>({
  name: "stats-box-subtree",
  title: "Value-over-time stats of one top-level box and its whole subtree",
  notes: `App path: ${APP_NOTES} The box is the top-level box with the most items in its subtree.`,
  async setup(ctx) {
    const { boxId } = await busiestTopLevelBox(ctx)
    return { boxId, today: fixedToday() }
  },
  contenders: {
    async app(ctx, { boxId, today }) {
      const series = await loadBoxStatsSeries(ctx.supabase as unknown as Supabase, ctx.focusUserId, [boxId], { today })
      const stats = series.get(boxId)
      if (!stats) throw new Error("box missing from the stats result")
      return stats
    },
    async sql(ctx, { boxId, today }) {
      const rows = await ctx.sql<StatsItemRow>(
        `WITH RECURSIVE tree AS (
           SELECT id FROM public.boxes WHERE id = $2 AND user_id = $1
           UNION ALL
           SELECT child.id FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         )
         SELECT ${SQL_STATS_ITEM_COLUMNS}
         FROM public.items i JOIN tree ON i.box_id = tree.id
         WHERE i.user_id = $1 AND NOT i.is_wishlist`,
        [ctx.focusUserId, boxId]
      )
      return statsFromRows(rows, today)
    },
    async cypher(ctx, { boxId, today }) {
      const rows = await ctx.cypher(
        `MATCH (:Box {id: $boxId, user_id: $userId})<-[:CHILD_OF]-*(:Box)<-[:IN_BOX]-(i:Item)
         WHERE i.user_id = $userId AND NOT i.is_wishlist
         RETURN ${CYPHER_STATS_ITEM_FIELDS}`,
        { boxId, userId: ctx.focusUserId }
      )
      return statsFromRows(statsRowsFromGraph(rows), today)
    },
  },
  normalize: statsFingerprint,
})

const wholeCollection = defineScenario<{ today: string }, BoxStatsSeries>({
  name: "stats-root",
  title: 'Value-over-time stats of the whole collection (scope "root")',
  notes: `App path: ${APP_NOTES} Scope "root" skips the tree and reads every collection item, boxed or not.`,
  async setup() {
    return { today: fixedToday() }
  },
  contenders: {
    async app(ctx, { today }) {
      const series = await loadBoxStatsSeries(ctx.supabase as unknown as Supabase, ctx.focusUserId, ROOT_STATS_SCOPE, { today })
      const stats = series.get(ROOT_STATS_SCOPE)
      if (!stats) throw new Error("root missing from the stats result")
      return stats
    },
    async sql(ctx, { today }) {
      const rows = await ctx.sql<StatsItemRow>(
        `SELECT ${SQL_STATS_ITEM_COLUMNS} FROM public.items i WHERE i.user_id = $1 AND NOT i.is_wishlist`,
        [ctx.focusUserId]
      )
      return statsFromRows(rows, today)
    },
    async cypher(ctx, { today }) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
         WHERE NOT i.is_wishlist
         RETURN ${CYPHER_STATS_ITEM_FIELDS}`,
        { userId: ctx.focusUserId }
      )
      return statsFromRows(statsRowsFromGraph(rows), today)
    },
  },
  normalize: statsFingerprint,
})

interface SparkParams {
  boxIds: string[]
  today: string
}

/** One sparkline per top-level box from rows tagged with their top-level box: what the route returns for each id. */
function sparklinesFromRows(boxIds: readonly string[], rows: readonly StatsItemRow[], today: string): Record<string, BoxSparklineSeries> {
  const byRoot: Record<string, StatsItemRow[]> = {}
  boxIds.forEach((id) => (byRoot[id] = []))
  rows.forEach((row) => {
    if (row.root && byRoot[row.root]) byRoot[row.root].push(row)
  })
  const out: Record<string, BoxSparklineSeries> = {}
  boxIds.forEach((id) => (out[id] = buildBoxSparkline(statsFromRows(byRoot[id], today))))
  return out
}

const sparklines = defineScenario<SparkParams, Record<string, BoxSparklineSeries>>({
  name: "stats-sparklines",
  title: "Sparklines for every top-level box at once",
  notes: `App path: the dashboard (lib/hooks/use-box-sparklines.ts) posts the top-level box ids in batches of ${BOX_SPARKLINE_MAX_BOXES} to /api/boxes/sparklines, in parallel; each batch runs loadBoxSparklines, i.e. ${APP_NOTES} The app contender calls loadBoxSparklines once per batch the same way (no HTTP hop). SQL and Cypher load every top-level box's subtree items in one statement, tagged with their top-level box, then run buildBoxStats + buildBoxSparkline per box.`,
  async setup(ctx) {
    const rows = await ctx.sql<{ id: string }>(
      "SELECT id FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL ORDER BY position, id",
      [ctx.focusUserId]
    )
    return { boxIds: rows.map((row) => row.id), today: fixedToday() }
  },
  contenders: {
    async app(ctx, { boxIds, today }) {
      const batches: string[][] = []
      for (let i = 0; i < boxIds.length; i += BOX_SPARKLINE_MAX_BOXES) batches.push(boxIds.slice(i, i + BOX_SPARKLINE_MAX_BOXES))
      const pages = await Promise.all(
        batches.map((batch) => loadBoxSparklines(ctx.supabase as unknown as Supabase, ctx.focusUserId, batch, { today }))
      )
      const out: Record<string, BoxSparklineSeries> = {}
      pages.forEach((page) => Object.keys(page).forEach((id) => (out[id] = page[id])))
      return out
    },
    async sql(ctx, { boxIds, today }) {
      const rows = await ctx.sql<StatsItemRow>(
        `WITH RECURSIVE tree AS (
           SELECT id, id AS root FROM public.boxes WHERE user_id = $1 AND id = ANY($2::uuid[])
           UNION ALL
           SELECT child.id, tree.root FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         )
         SELECT tree.root, ${SQL_STATS_ITEM_COLUMNS}
         FROM public.items i JOIN tree ON i.box_id = tree.id
         WHERE i.user_id = $1 AND NOT i.is_wishlist`,
        [ctx.focusUserId, boxIds]
      )
      return sparklinesFromRows(boxIds, rows, today)
    },
    async cypher(ctx, { boxIds, today }) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:ROOT_BOX]->(top:Box) WHERE top.id IN $boxIds
         MATCH (top)<-[:CHILD_OF]-*(:Box)<-[:IN_BOX]-(i:Item)
         WHERE i.user_id = $userId AND NOT i.is_wishlist
         RETURN top.id AS root, ${CYPHER_STATS_ITEM_FIELDS}`,
        { boxIds, userId: ctx.focusUserId }
      )
      return sparklinesFromRows(boxIds, statsRowsFromGraph(rows), today)
    },
  },
  normalize: (result) =>
    Object.keys(result)
      .sort()
      .map((id) => {
        const line = result[id]
        return {
          id,
          dates: line.dates,
          value: line.value.map(cents),
          acquisition: line.acquisition.map(cents),
          currentValue: cents(line.currentValue),
          totalAcquisition: cents(line.totalAcquisition),
        }
      }),
})

const scenarios = [boxSubtree, wholeCollection, sparklines]
export default scenarios
