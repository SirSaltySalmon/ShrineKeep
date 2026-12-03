import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { countCollectionItemsInBoxSubtrees } from "../../lib/api/copy-expand"
import { validateBoxesMove } from "../../lib/api/move-box"
import { mapBox } from "../../lib/graph/mappers"
import { LOCAL_STACK } from "../../lib/graph/testing/env"
import { signLocalJwt } from "../../lib/graph/testing/local-supabase"
import { countDescendantsById } from "../../lib/sharing/box-editor"
import { defineScenario, type BenchContext, type Scenario } from "../lib/scenario"

/**
 * Box-tree reads on the seeded focus user: children, breadcrumbs, subtree
 * walks, the dashboard's descendant counts and the move cycle check. Nothing
 * here writes, so the scenarios read the shared seeded data directly.
 */

/** `PGRST_DB_MAX_ROWS` in bench/docker-compose.yml, which is also the hosted Supabase default. */
export const POSTGREST_MAX_ROWS = 1000

/**
 * supabase-js as `userId` through the local PostgREST, like `createLocalSupabase`,
 * except that a response PostgREST cut at max-rows fails instead of reaching the
 * app as if it were complete. The app does not check for that today, so it would
 * silently compute on a partial tree; the benchmark reports that as FAILS.
 */
export function strictLocalSupabase(userId: string): SupabaseClient {
  const strictFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes("/storage/v1/")) {
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
    }
    const response = await fetch(url.replace("/rest/v1", ""), init)
    const range = response.headers.get("content-range")
    // A HEAD request (count only) returns no rows, so nothing can be cut. A max-rows-sized answer is cut when the
    // total is larger, or unknown (no count requested): PostgREST cannot tell those apart, so it counts as cut.
    const match = range && init?.method !== "HEAD" ? /^(\d+)-(\d+)\/(\d+|\*)$/.exec(range) : null
    if (match) {
      const returned = Number(match[2]) - Number(match[1]) + 1
      const cut = returned >= POSTGREST_MAX_ROWS && (match[3] === "*" || Number(match[3]) > Number(match[2]) + 1)
      if (cut)
        throw new Error(
          `PostgREST max-rows cut a response at ${POSTGREST_MAX_ROWS} rows; the app would use the partial answer as complete`
        )
    }
    return response
  }
  return createClient(LOCAL_STACK.postgrestUrl, signLocalJwt({ role: "authenticated", sub: userId }), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: strictFetch },
  })
}

/** The app's functions take the server client type; the local client is the same supabase-js client. */
type AppSupabase = Parameters<typeof validateBoxesMove>[0]
export const asAppClient = (client: SupabaseClient) => client as unknown as AppSupabase

/** The focus user's top-level box with the most descendants. */
async function largestTopLevelBox(ctx: BenchContext): Promise<{ id: string; size: number }> {
  const rows = await ctx.sql<{ id: string; size: number }>(
    `WITH RECURSIVE tree AS (
       SELECT id, id AS root FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL
       UNION ALL
       SELECT child.id, tree.root FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
     )
     SELECT root AS id, count(*)::int AS size FROM tree GROUP BY root ORDER BY count(*) DESC, root LIMIT 1`,
    [ctx.focusUserId]
  )
  if (!rows[0]) throw new Error("the focus user has no boxes")
  return rows[0]
}

/** Every focus box with its depth (1 = top level) and top-level ancestor. */
async function boxDepths(ctx: BenchContext): Promise<{ id: string; depth: number; root: string }[]> {
  return ctx.sql<{ id: string; depth: number; root: string }>(
    `WITH RECURSIVE tree AS (
       SELECT id, 1 AS depth, id AS root FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL
       UNION ALL
       SELECT child.id, tree.depth + 1, tree.root FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
     )
     SELECT id, depth, root FROM tree ORDER BY depth DESC, id`,
    [ctx.focusUserId]
  )
}

const sortedIds = (ids: string[]) => ids.slice().sort()

const children = defineScenario<{ boxId: string; client: SupabaseClient }, string[]>({
  name: "tree-children",
  title: "Children of the box with the most children, ordered by position",
  notes:
    "App path: the dashboard folder query in lib/hooks/use-dashboard-data.ts (select * where parent_box_id = box order by position), one PostgREST round trip.",
  async setup(ctx) {
    const rows = await ctx.sql<{ id: string }>(
      `SELECT parent_box_id AS id FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NOT NULL
       GROUP BY parent_box_id ORDER BY count(*) DESC, parent_box_id LIMIT 1`,
      [ctx.focusUserId]
    )
    if (!rows[0]) throw new Error("the focus user has no nested boxes")
    // The seed numbers siblings 0..n-1, so ordering by position alone (as the app does) is not ambiguous.
    return { boxId: rows[0].id, client: strictLocalSupabase(ctx.focusUserId) }
  },
  contenders: {
    async app(ctx, { boxId, client }) {
      const { data, error } = await client
        .from("boxes")
        .select("*")
        .eq("user_id", ctx.focusUserId)
        .eq("parent_box_id", boxId)
        .order("position", { ascending: true })
      if (error) throw error
      return (data ?? []).map((row) => row.id as string)
    },
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ id: string }>(
        "SELECT * FROM public.boxes WHERE user_id = $1 AND parent_box_id = $2 ORDER BY position, id",
        [ctx.focusUserId, boxId]
      )
      return rows.map((row) => row.id)
    },
    async cypher(ctx, { boxId }) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(parent:Box {id: $boxId})<-[:CHILD_OF]-(child:Box)
         RETURN child, parent.id AS parent_box_id ORDER BY child.position, child.id`,
        { userId: ctx.focusUserId, boxId }
      )
      return rows.map((row) => mapBox(row.child, row.parent_box_id).id as string)
    },
  },
  normalize: (ids) => ids,
})

const ancestors = defineScenario<{ boxId: string; depth: number }, string[]>({
  name: "tree-ancestors",
  title: "Breadcrumbs (every ancestor, root first) of the deepest box",
  notes:
    "App path: components/breadcrumbs.tsx fetches select * by id, then its parent, one PostgREST round trip per level (depth round trips).",
  async setup(ctx) {
    const deepest = (await boxDepths(ctx))[0]
    return { boxId: deepest.id, depth: deepest.depth }
  },
  contenders: {
    async app(ctx, { boxId }) {
      const path: { id: string; parent_box_id: string | null }[] = []
      let currentId: string | null = boxId
      while (currentId) {
        const { data } = (await ctx.supabase.from("boxes").select("*").eq("id", currentId).single()) as {
          data: { id: string; parent_box_id: string | null } | null
        }
        if (!data) break
        path.unshift(data)
        currentId = data.parent_box_id || null
      }
      return path.map((box) => box.id)
    },
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ id: string }>(
        `WITH RECURSIVE chain AS (
           SELECT b.*, 0 AS up FROM public.boxes b WHERE b.id = $2 AND b.user_id = $1
           UNION ALL
           SELECT parent.*, chain.up + 1 FROM public.boxes parent JOIN chain ON parent.id = chain.parent_box_id WHERE parent.user_id = $1
         )
         SELECT * FROM chain ORDER BY up DESC`,
        [ctx.focusUserId, boxId]
      )
      return rows.map((row) => row.id)
    },
    async cypher(ctx, { boxId }) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(box:Box {id: $boxId})
         MATCH path = (box)-[:CHILD_OF]->*(top:Box)
         WHERE NOT (top)-[:CHILD_OF]->(:Box)
         RETURN [node IN reverse(nodes(path)) | node {.*}] AS chain`,
        { userId: ctx.focusUserId, boxId }
      )
      const chain = (rows[0]?.chain ?? []) as Record<string, unknown>[]
      return chain.map((box) => box.id as string)
    },
  },
  normalize: (ids) => ids,
})

/** `fetchSubtreeBoxIds` in lib/api/copy-expand.ts (not exported), verbatim: one `.in()` round trip per level. */
async function fetchSubtreeBoxIds(supabase: SupabaseClient, userId: string, rootIds: string[]): Promise<string[]> {
  const allBoxIds = new Set<string>(rootIds)
  let currentLevel = rootIds.slice()
  while (currentLevel.length > 0) {
    const { data: children, error } = await supabase
      .from("boxes")
      .select("id")
      .in("parent_box_id", currentLevel)
      .eq("user_id", userId)
    if (error) throw error
    if (!children?.length) break
    currentLevel = children.map((c) => c.id as string)
    currentLevel.forEach((id) => allBoxIds.add(id))
  }
  return Array.from(allBoxIds)
}

const subtreeIds = defineScenario<{ boxId: string; client: SupabaseClient }, string[]>({
  name: "tree-subtree-ids",
  title: "Every box id in the largest top-level box's subtree (itself included)",
  notes:
    "App path: fetchSubtreeBoxIds in lib/api/copy-expand.ts (copy/paste and subtree counts), one PostgREST .in(parent_box_id, level) round trip per level; the URL grows with the widest level.",
  async setup(ctx) {
    const largest = await largestTopLevelBox(ctx)
    return { boxId: largest.id, client: strictLocalSupabase(ctx.focusUserId) }
  },
  contenders: {
    app: (ctx, { boxId, client }) => fetchSubtreeBoxIds(client, ctx.focusUserId, [boxId]),
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ id: string }>(
        `WITH RECURSIVE tree AS (
           SELECT id FROM public.boxes WHERE id = $2 AND user_id = $1
           UNION ALL
           SELECT child.id FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         )
         SELECT id FROM tree`,
        [ctx.focusUserId, boxId]
      )
      return rows.map((row) => row.id)
    },
    async cypher(ctx, { boxId }) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(top:Box {id: $boxId})
         MATCH (top)<-[:CHILD_OF]-*(box:Box)
         RETURN box.id AS id`,
        { userId: ctx.focusUserId, boxId }
      )
      return rows.map((row) => row.id as string)
    },
  },
  normalize: sortedIds,
})

const subtreeItemCount = defineScenario<{ boxId: string; client: SupabaseClient }, number>({
  name: "tree-subtree-item-count",
  title: "Collection items anywhere under the largest top-level box",
  notes:
    "App path: countCollectionItemsInBoxSubtrees in lib/api/copy-expand.ts (paste cap pre-check): the per-level subtree walk, then one count(exact) with .in(box_id, every subtree id).",
  async setup(ctx) {
    const largest = await largestTopLevelBox(ctx)
    return { boxId: largest.id, client: strictLocalSupabase(ctx.focusUserId) }
  },
  contenders: {
    app: (ctx, { boxId, client }) => countCollectionItemsInBoxSubtrees(asAppClient(client), ctx.focusUserId, [boxId]),
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ n: number }>(
        `WITH RECURSIVE tree AS (
           SELECT id FROM public.boxes WHERE id = $2 AND user_id = $1
           UNION ALL
           SELECT child.id FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         )
         SELECT count(*)::int AS n FROM public.items i JOIN tree ON i.box_id = tree.id
         WHERE i.user_id = $1 AND NOT i.is_wishlist`,
        [ctx.focusUserId, boxId]
      )
      return rows[0].n
    },
    async cypher(ctx, { boxId }) {
      // IN_BOX only ever links collection items (wishlist items use WISHLIST_FOR).
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(top:Box {id: $boxId})
         MATCH (top)<-[:CHILD_OF]-*(:Box)<-[:IN_BOX]-(item:Item)
         RETURN count(item) AS n`,
        { userId: ctx.focusUserId, boxId }
      )
      return Number(rows[0].n)
    },
  },
  normalize: (count) => count,
})

type CountPairs = [string, number][]
const nonZeroPairs = (counts: Record<string, number>): CountPairs =>
  Object.keys(counts)
    .filter((id) => counts[id] > 0)
    .sort()
    .map((id): [string, number] => [id, counts[id]])

const descendantCounts = defineScenario<{ client: SupabaseClient }, Record<string, number>>({
  name: "tree-descendant-counts",
  title: "Descendant count of every box the user owns (dashboard, each folder load)",
  notes:
    "App path: lib/hooks/use-dashboard-data.ts selects id, parent_box_id for the whole tree (one PostgREST request) and runs countDescendantsById from lib/sharing/box-editor.ts in the browser.",
  async setup(ctx) {
    return { client: strictLocalSupabase(ctx.focusUserId) }
  },
  contenders: {
    async app(ctx, { client }) {
      const { data, error } = await client.from("boxes").select("id, parent_box_id").eq("user_id", ctx.focusUserId)
      if (error) throw error
      return countDescendantsById((data ?? []) as { id: string; parent_box_id: string | null }[])
    },
    async sql(ctx) {
      const rows = await ctx.sql<{ id: string; n: number }>(
        `WITH RECURSIVE closure(ancestor_id) AS (
           SELECT parent_box_id FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NOT NULL
           UNION ALL
           SELECT parent.parent_box_id FROM closure JOIN public.boxes parent ON parent.id = closure.ancestor_id
           WHERE parent.user_id = $1 AND parent.parent_box_id IS NOT NULL
         )
         SELECT ancestor_id AS id, count(*)::int AS n FROM closure GROUP BY ancestor_id`,
        [ctx.focusUserId]
      )
      const counts: Record<string, number> = {}
      rows.forEach((row) => (counts[row.id] = row.n))
      return counts
    },
    async cypher(ctx) {
      const rows = await ctx.cypher(
        `MATCH (:User {id: $userId})-[:OWNS]->(:Box)-[:CHILD_OF]->+(ancestor:Box)
         RETURN ancestor.id AS id, count(*) AS n`,
        { userId: ctx.focusUserId }
      )
      const counts: Record<string, number> = {}
      rows.forEach((row) => (counts[row.id as string] = Number(row.n)))
      return counts
    },
  },
  normalize: nonZeroPairs,
})

type Verdict = "rejected" | "accepted"

/** The move cycle check alone: may `boxId` move under `targetId`? Nothing is written. */
function cycleCheck(
  name: string,
  title: string,
  pick: (ctx: BenchContext) => Promise<{ boxId: string; targetId: string }>
): Scenario<{ boxId: string; targetId: string }, Verdict> {
  return defineScenario<{ boxId: string; targetId: string }, Verdict>({
    name,
    title,
    notes:
      "App path: validateBoxesMove in lib/api/move-box.ts walks the target's ancestor chain with one PostgREST .single() per level. The guard_box_tree trigger repeats the same check inside the UPDATE, so the walk is extra work.",
    setup: pick,
    contenders: {
      async app(ctx, { boxId, targetId }) {
        try {
          await validateBoxesMove(asAppClient(ctx.supabase), ctx.focusUserId, [boxId], targetId)
          return "accepted"
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message.startsWith("Cannot move box") || error.message === "A box cannot be moved into itself")
          )
            return "rejected"
          throw error
        }
      },
      async sql(ctx, { boxId, targetId }) {
        const rows = await ctx.sql<{ cycle: boolean }>(
          `WITH RECURSIVE chain AS (
             SELECT id, parent_box_id FROM public.boxes WHERE id = $3 AND user_id = $1
             UNION ALL
             SELECT parent.id, parent.parent_box_id FROM public.boxes parent JOIN chain ON parent.id = chain.parent_box_id WHERE parent.user_id = $1
           )
           SELECT EXISTS (SELECT 1 FROM chain WHERE id = $2) AS cycle`,
          [ctx.focusUserId, boxId, targetId]
        )
        return rows[0].cycle ? "rejected" : "accepted"
      },
      async cypher(ctx, { boxId, targetId }) {
        const rows = await ctx.cypher(
          `MATCH (owner:User {id: $userId})-[:OWNS]->(target:Box {id: $targetId})
           RETURN EXISTS { (target)-[:CHILD_OF]->*(:Box {id: $boxId, user_id: $userId}) } AS cycle`,
          { userId: ctx.focusUserId, boxId, targetId }
        )
        return rows[0]?.cycle ? "rejected" : "accepted"
      },
    },
    normalize: (verdict) => verdict,
  })
}

const cycleReject = cycleCheck(
  "tree-cycle-check-reject",
  "Cycle check: move a top-level box under its own deepest descendant (rejected)",
  async (ctx) => {
    const depths = await boxDepths(ctx)
    const deepest = depths[0]
    if (!deepest || deepest.depth < 2) throw new Error("the focus user needs a nested box")
    return { boxId: deepest.root, targetId: deepest.id }
  }
)

const cycleAccept = cycleCheck(
  "tree-cycle-check-accept",
  "Cycle check: move a top-level box under the deepest box of another tree (accepted)",
  async (ctx) => {
    const depths = await boxDepths(ctx)
    const deepest = depths[0]
    // Deepest box in a different top-level tree, so the walk is as long as the data allows.
    const other = depths.filter((box) => box.root !== deepest.root)[0]
    if (!other) throw new Error("the focus user needs at least two top-level boxes")
    return { boxId: deepest.root, targetId: other.id }
  }
)

const treeReads = [children, ancestors, subtreeIds, subtreeItemCount, descendantCounts, cycleReject, cycleAccept]
export default treeReads
