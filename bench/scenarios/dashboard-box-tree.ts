import type { BoxTreeResult } from "../../lib/dashboard/box-tree"
import { createGraphDashboard } from "../../lib/data/dashboard/neo4j"
import { loadSupabaseBoxTree } from "../../lib/data/dashboard/supabase"
import { defineScenario } from "../lib/scenario"

type TreeRow = { id: string; parent_box_id?: string | null; position?: number | null; created_at?: string | null }

/** What must match: every box's id, parent and position, in id order. */
interface TreeFingerprint {
  boxes: [string, string | null, number | null][]
}

function fingerprint(boxes: readonly TreeRow[]): TreeFingerprint {
  return {
    boxes: boxes
      .map((box): [string, string | null, number | null] => [box.id, box.parent_box_id ?? null, box.position ?? null])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  }
}

function rowsOf(result: BoxTreeResult<TreeRow>): TreeRow[] {
  if (result.status !== "ok") throw new Error(`box tree answered ${result.status}`)
  return result.boxes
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

const boxTree = defineScenario<{ boxes: number }, TreeRow[]>({
  name: "dashboard-box-tree",
  title: "Dashboard box tree: every box the owner has, full rows, in one read",
  notes:
    "The read the dashboard caches to derive every folder, count and breadcrumb (loadBoxTree, lib/data/dashboard). App path: loadSupabaseBoxTree through the dashboard_box_tree SQL function, one round trip returning the revision and every box. The dashboard-box-tree-two-step scenario times the read it replaces. SQL: one direct statement. Cypher: the neo4j loadBoxTree statement (revision, count guard, one row per box), mapped and sorted as the app does. The 5,000-box cap is lifted on the Supabase path so every scale is timed; the Cypher path keeps it, so a scale past it reports too large.",
  async setup(ctx) {
    const rows = await ctx.sql<{ boxes: number }>(
      `SELECT count(*)::int AS boxes FROM public.boxes WHERE user_id = $1`,
      [ctx.focusUserId]
    )
    return rows[0]
  },
  contenders: {
    app: (ctx) =>
      onBackend("supabase", async () =>
        rowsOf(await loadSupabaseBoxTree(ctx.supabase, ctx.focusUserId, null, Number.MAX_SAFE_INTEGER))
      ),
    async sql(ctx) {
      const rows = await ctx.sql<Record<string, unknown>>(
        `SELECT * FROM public.boxes WHERE user_id = $1 ORDER BY position, created_at, id`,
        [ctx.focusUserId]
      )
      return rows.map((row) => ({
        id: String(row.id),
        parent_box_id: (row.parent_box_id as string | null) ?? null,
        position: row.position === null ? null : Number(row.position),
        created_at: row.created_at instanceof Date ? row.created_at.toISOString() : (row.created_at as string),
      }))
    },
    cypher: (ctx) =>
      onBackend("neo4j", async () =>
        rowsOf((await createGraphDashboard().loadBoxTree(ctx.focusUserId, null)) as BoxTreeResult<TreeRow>)
      ),
  },
  normalize: (rows) => fingerprint(rows),
})

const boxTreeInTwoSteps = defineScenario<{ boxes: number }, TreeRow[]>({
  name: "dashboard-box-tree-two-step",
  title: "Dashboard box tree without the SQL function: the revision, then the boxes",
  notes:
    "The box tree on a Supabase project without the dashboard_box_tree migration (and before it existed): the owner's sharing_revision, then `boxes select *` paged through PostgREST (the first page with an exact count, the rest in parallel). App column only: compare it with the app column of dashboard-box-tree to see what the function saves. On one machine that is small; over a network it is one whole round trip.",
  async setup(ctx) {
    const rows = await ctx.sql<{ boxes: number }>(
      `SELECT count(*)::int AS boxes FROM public.boxes WHERE user_id = $1`,
      [ctx.focusUserId]
    )
    return rows[0]
  },
  contenders: {
    app: (ctx) =>
      onBackend("supabase", async () =>
        rowsOf(await loadSupabaseBoxTree(ctx.supabase, ctx.focusUserId, null, Number.MAX_SAFE_INTEGER, { rpc: false }))
      ),
  },
  normalize: (rows) => fingerprint(rows),
})

const scenarios = [boxTree, boxTreeInTwoSteps]
export default scenarios
