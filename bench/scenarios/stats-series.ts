import { loadBoxSparklines } from "../../lib/services/boxes/load-box-sparklines"
import { loadBoxStatsSeries, loadStatsSnapshot, ROOT_STATS_SCOPE } from "../../lib/services/boxes/load-box-stats"
import { buildBoxSparkline, BOX_SPARKLINE_MAX_BOXES, type BoxSparklineSeries } from "../../lib/stats/box-sparkline"
import type { BoxStatsSeries } from "../../lib/stats/box-stats-series"
import {
  buildStatsSnapshot,
  indexStatsSnapshot,
  snapshotScopeStats,
  snapshotSparklines,
  STATS_SNAPSHOT_MAX_PAGED_ROWS,
  STATS_SNAPSHOT_MAX_ROWS,
  STATS_SNAPSHOT_ROOT,
  type StatsSnapshot,
} from "../../lib/stats/stats-snapshot"
import type { BoxStatsValueRecord } from "../../lib/stats/box-stats-series"
import type { LoadStatsSnapshotResult } from "../../lib/services/boxes/load-box-stats"
import { defineScenario, type BenchContext } from "../lib/scenario"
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
      const series = await loadBoxStatsSeries(ctx.supabase as unknown as Supabase, ctx.focusUserId, ROOT_STATS_SCOPE, {
        today,
      })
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
function sparklinesFromRows(
  boxIds: readonly string[],
  rows: readonly StatsItemRow[],
  today: string
): Record<string, BoxSparklineSeries> {
  const byRoot: Record<string, StatsItemRow[]> = {}
  boxIds.forEach((id) => (byRoot[id] = []))
  rows.forEach((row) => {
    if (row.root && byRoot[row.root]) byRoot[row.root].push(row)
  })
  const out: Record<string, BoxSparklineSeries> = {}
  boxIds.forEach((id) => (out[id] = buildBoxSparkline(statsFromRows(byRoot[id], today))))
  return out
}

function sparklinesFingerprint(result: Record<string, BoxSparklineSeries>): unknown {
  return Object.keys(result)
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
    })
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
      for (let i = 0; i < boxIds.length; i += BOX_SPARKLINE_MAX_BOXES)
        batches.push(boxIds.slice(i, i + BOX_SPARKLINE_MAX_BOXES))
      const pages = await Promise.all(
        batches.map((batch) =>
          loadBoxSparklines(ctx.supabase as unknown as Supabase, ctx.focusUserId, batch, { today })
        )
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
  normalize: sparklinesFingerprint,
})

// ---------- a dashboard visit: enter, then open one box ----------

interface VisitParams {
  /** The busiest top-level box: the one the visit opens. */
  boxId: string
  /** The cards on the dashboard's first screen. */
  topIds: string[]
  /** The cards shown once `boxId` is open. */
  childIds: string[]
  today: string
}

/** Every stats figure the dashboard shows over the visit. */
interface VisitResult {
  root: BoxStatsSeries
  top: Record<string, BoxSparklineSeries>
  box: BoxStatsSeries
  children: Record<string, BoxSparklineSeries>
}

async function visitSetup(ctx: BenchContext): Promise<VisitParams> {
  const { boxId } = await busiestTopLevelBox(ctx)
  const top = await ctx.sql<{ id: string }>(
    "SELECT id FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL ORDER BY position, id",
    [ctx.focusUserId]
  )
  const children = await ctx.sql<{ id: string }>(
    "SELECT id FROM public.boxes WHERE user_id = $1 AND parent_box_id = $2 ORDER BY position, id",
    [ctx.focusUserId, boxId]
  )
  return { boxId, topIds: top.map((row) => row.id), childIds: children.map((row) => row.id), today: fixedToday() }
}

function visitFingerprint(result: VisitResult): unknown {
  return {
    root: statsFingerprint(result.root),
    top: sparklinesFingerprint(result.top),
    box: statsFingerprint(result.box),
    children: sparklinesFingerprint(result.children),
  }
}

/** Run the app's own loader against one store. Contenders run one at a time, so the switch cannot leak. */
async function onBackend<T>(backend: "supabase" | "neo4j", work: () => Promise<T>): Promise<T> {
  const before = process.env.DATA_BACKEND
  process.env.DATA_BACKEND = backend
  try {
    return await work()
  } finally {
    if (before === undefined) delete process.env.DATA_BACKEND
    else process.env.DATA_BACKEND = before
  }
}

/** The visit as the app made it before the snapshot: four reads, two when the dashboard opens and two when the box does. */
async function visitPerScope(ctx: BenchContext, { boxId, topIds, childIds, today }: VisitParams): Promise<VisitResult> {
  const supabase = ctx.supabase as unknown as Supabase
  const user = ctx.focusUserId
  const cards = async (boxIds: string[]) => {
    const batches: string[][] = []
    for (let i = 0; i < boxIds.length; i += BOX_SPARKLINE_MAX_BOXES)
      batches.push(boxIds.slice(i, i + BOX_SPARKLINE_MAX_BOXES))
    const pages = await Promise.all(batches.map((batch) => loadBoxSparklines(supabase, user, batch, { today })))
    const out: Record<string, BoxSparklineSeries> = {}
    pages.forEach((page) => Object.keys(page).forEach((id) => (out[id] = page[id])))
    return out
  }
  const [rootSeries, top] = await Promise.all([
    loadBoxStatsSeries(supabase, user, ROOT_STATS_SCOPE, { today }),
    cards(topIds),
  ])
  const [boxSeries, children] = await Promise.all([
    loadBoxStatsSeries(supabase, user, [boxId], { today }),
    cards(childIds),
  ])
  const root = rootSeries.get(ROOT_STATS_SCOPE)
  const box = boxSeries.get(boxId)
  if (!root || !box) throw new Error("a scope is missing from the stats result")
  return { root, top, box, children }
}

/** The same figures from one snapshot, worked out the way the browser does it. */
function visitFromSnapshot(snapshot: StatsSnapshot, { boxId, topIds, childIds }: VisitParams): VisitResult {
  const index = indexStatsSnapshot(snapshot)
  const root = snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)
  const box = snapshotScopeStats(index, boxId)
  if (!root || !box) throw new Error("a scope is missing from the snapshot")
  return { root, top: snapshotSparklines(index, topIds), box, children: snapshotSparklines(index, childIds) }
}

function loaded(result: LoadStatsSnapshotResult): StatsSnapshot {
  if (result.status !== "ok") throw new Error(`no snapshot: ${result.status}`)
  return result.snapshot
}

const VISIT_NOTES =
  "A dashboard visit: open the dashboard (whole-collection stats and a sparkline per top-level box), then open the top-level box with the most items (its stats and a sparkline per box directly inside it). Timings include building every series, wherever the app does it."

const visitPerScopeScenario = defineScenario<VisitParams, VisitResult>({
  name: "stats-visit-per-scope",
  title: "Dashboard visit, before the snapshot: every scope read again from the store",
  notes: `${VISIT_NOTES} Before the snapshot the app made four reads, two in parallel when the dashboard opens and two when the box does, each loading its scope's items and value history again (loadBoxStatsSeries and loadBoxSparklines). This is still what a collection too large for a snapshot gets. The app column is the Supabase path, the Cypher column the same loaders in neo4j mode. There is no SQL contender. The four reads run in one Node process here; in production each is its own request, so the parallel pairs overlap more than this shows.`,
  setup: visitSetup,
  contenders: {
    app: (ctx, params) => onBackend("supabase", () => visitPerScope(ctx, params)),
    cypher: (ctx, params) => onBackend("neo4j", () => visitPerScope(ctx, params)),
  },
  normalize: visitFingerprint,
})

const visitSnapshotScenario = defineScenario<VisitParams, VisitResult>({
  name: "stats-visit-snapshot",
  title: "Dashboard visit, with the snapshot: one read, every scope worked out from it",
  notes: `${VISIT_NOTES} With the snapshot the app makes one read (loadStatsSnapshot behind GET /api/boxes/stats-snapshot) that returns the box tree and each box's daily value changes, and derives all four from it (lib/stats/stats-snapshot.ts); opening the box makes no request. The app column is the Supabase path: the stats_snapshot SQL function through PostgREST, which groups the changes in the database. The Cypher column is loadStatsSnapshot in neo4j mode: one statement streaming a row per box and item, grouped in the app. The SQL column is one direct statement returning every item with its value history, grouped in the app by the same code as the Cypher column, so it shows what grouping in the database saves. The row limit (${STATS_SNAPSHOT_MAX_ROWS} source rows) is lifted so every size is timed.`,
  setup: visitSetup,
  contenders: {
    app: async (ctx, params) =>
      visitFromSnapshot(
        loaded(
          await onBackend("supabase", () =>
            loadStatsSnapshot(ctx.supabase as unknown as Supabase, ctx.focusUserId, {
              today: params.today,
              maxRows: Infinity,
            })
          )
        ),
        params
      ),
    async sql(ctx, params) {
      const rows = await ctx.sql<{
        boxes: StatsSnapshot["boxes"]
        items: (StatsItemRow & { box_id: string | null })[]
      }>(
        `SELECT
           (SELECT coalesce(json_agg(json_build_object('id', b.id, 'parent_box_id', b.parent_box_id) ORDER BY b.id), '[]'::json)
            FROM public.boxes b WHERE b.user_id = $1) AS boxes,
           (SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)
            FROM (SELECT i.box_id, ${SQL_STATS_ITEM_COLUMNS}
                  FROM public.items i WHERE i.user_id = $1 AND NOT i.is_wishlist ORDER BY i.id) t) AS items`,
        [ctx.focusUserId]
      )
      const records: BoxStatsValueRecord[] = []
      rows[0].items.forEach((item) =>
        item.records.forEach(([value, recordedAt]) =>
          records.push({ item_id: item.id, value, recorded_at: recordedAt })
        )
      )
      return visitFromSnapshot(buildStatsSnapshot(rows[0].boxes, rows[0].items, records, params.today, null), params)
    },
    cypher: async (ctx, params) =>
      visitFromSnapshot(
        loaded(
          await onBackend("neo4j", () =>
            loadStatsSnapshot(ctx.supabase as unknown as Supabase, ctx.focusUserId, {
              today: params.today,
              maxRows: Infinity,
            })
          )
        ),
        params
      ),
  },
  normalize: visitFingerprint,
})

const visitPagedScenario = defineScenario<VisitParams, VisitResult>({
  name: "stats-visit-snapshot-paged",
  title: "Dashboard visit with the snapshot, on a Supabase project without the SQL function",
  notes: `${VISIT_NOTES} The same snapshot when the stats_snapshot migration has not been applied: the app pages every item and value record through PostgREST (1000 rows a request) and groups them itself. The app refuses this path past ${STATS_SNAPSHOT_MAX_PAGED_ROWS} source rows; the limit is lifted here. App column only: compare it with the app column of stats-visit-snapshot to see what the migration buys.`,
  setup: visitSetup,
  contenders: {
    app: async (ctx, params) =>
      visitFromSnapshot(
        loaded(
          await onBackend("supabase", () =>
            loadStatsSnapshot(ctx.supabase as unknown as Supabase, ctx.focusUserId, {
              today: params.today,
              maxRows: Infinity,
              rpc: false,
            })
          )
        ),
        params
      ),
  },
  normalize: visitFingerprint,
})

interface RevisitParams {
  today: string
  pg: string
  graph: string
}

const revisitScenario = defineScenario<RevisitParams, string>({
  name: "stats-revisit-unchanged",
  title: "Asking for the snapshot again when nothing changed",
  notes:
    "A refocus, a remount or a reload: the browser sends the revision of the snapshot it holds and the server answers 'unchanged' without reading the collection. One round trip on each store: the revision check is the first step of the stats_snapshot function and of the Cypher statement. No SQL contender.",
  async setup(ctx) {
    const today = fixedToday()
    const supabase = ctx.supabase as unknown as Supabase
    const pg = loaded(
      await onBackend("supabase", () => loadStatsSnapshot(supabase, ctx.focusUserId, { today, maxRows: Infinity }))
    )
    const graph = loaded(
      await onBackend("neo4j", () => loadStatsSnapshot(supabase, ctx.focusUserId, { today, maxRows: Infinity }))
    )
    if (!pg.revision || !graph.revision) throw new Error("setup: a snapshot has no revision")
    return { today, pg: pg.revision, graph: graph.revision }
  },
  contenders: {
    app: async (ctx, { today, pg }) =>
      (
        await onBackend("supabase", () =>
          loadStatsSnapshot(ctx.supabase as unknown as Supabase, ctx.focusUserId, { today, haveRevision: pg })
        )
      ).status,
    cypher: async (ctx, { today, graph }) =>
      (
        await onBackend("neo4j", () =>
          loadStatsSnapshot(ctx.supabase as unknown as Supabase, ctx.focusUserId, { today, haveRevision: graph })
        )
      ).status,
  },
  normalize: (status) => status,
})

const scenarios = [
  boxSubtree,
  wholeCollection,
  sparklines,
  visitPerScopeScenario,
  visitSnapshotScenario,
  visitPagedScenario,
  revisitScenario,
]
export default scenarios
