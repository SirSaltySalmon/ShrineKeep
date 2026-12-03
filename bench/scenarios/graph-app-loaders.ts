import type { SupabaseClient } from "@supabase/supabase-js"
import { getCopySource } from "../../lib/data/copy"
import { getDashboardData } from "../../lib/data/dashboard"
import { getBackendRpc } from "../../lib/data/rpc"
import { getSearchData } from "../../lib/data/search"
import { getSubtreeData } from "../../lib/data/subtree"
import { getWishlistData } from "../../lib/data/wishlist"
import { loadDashboardRootData } from "../../lib/services/dashboard/load-dashboard-root"
import { normalizeItem } from "../../lib/utils"
import { defineScenario, type BenchContext } from "../lib/scenario"
import dashboardRoot from "./items-dashboard-root"
import { assertNotTruncated, cents, itemFingerprint, POSTGREST_MAX_ROWS, type LoadedItem } from "./items-shared"

/*
 * The app's own loaders, timed on both stores: `app` is the loader in
 * supabase mode (PostgREST), `cypher` the same loader in neo4j mode. Unlike
 * the other scenarios, whose Cypher contenders are hand-written statements,
 * these show what a change to a loader's statement or its result mapping
 * costs or saves. No SQL contender.
 */

type Supabase = Parameters<typeof loadDashboardRootData>[0]
type Loose = Record<string, unknown>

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

/** Both contenders of a loader scenario: the same call, once per store. */
function bothStores<P, R>(call: (ctx: BenchContext, params: P) => Promise<R>) {
  return {
    app: (ctx: BenchContext, params: P) => onBackend("supabase", () => call(ctx, params)),
    cypher: (ctx: BenchContext, params: P) => onBackend("neo4j", () => call(ctx, params)),
  }
}

function items(rows: readonly Loose[]): LoadedItem[] {
  return rows.map((row) => normalizeItem(row) as unknown as LoadedItem)
}

function byId(a: unknown[], b: unknown[]): number {
  return String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0
}

function boxFingerprint(boxes: readonly Loose[]): unknown[] {
  return boxes
    .map((box) => [
      box.id,
      box.parent_box_id ?? null,
      box.name,
      box.description ?? null,
      box.position ?? null,
      box.created_at,
      box.updated_at,
    ])
    .sort(byId)
}

const NOTES =
  "The app's own loader, timed in both modes: app = supabase mode (PostgREST), cypher = neo4j mode (one Cypher statement through the app's mapping). No SQL contender."

// ---------- dashboard ----------

const root = defineScenario({
  name: "graph-app-dashboard-root",
  title: "Dashboard root load through the app's loader (loadDashboardRootData)",
  notes: `${NOTES} Top-level boxes, loose items with photos and tags, tags, and the descendant and child counts of every box.`,
  setup: dashboardRoot.setup,
  contenders: bothStores(async (ctx, expected: Awaited<ReturnType<typeof dashboardRoot.setup>>) => {
    const data = await loadDashboardRootData(ctx.supabase as unknown as Supabase, ctx.focusUserId)
    assertNotTruncated("box tree", Object.keys(data.descendantCounts).length, expected.boxes)
    assertNotTruncated("loose items", data.initialItems.length, expected.rootItems)
    return data
  }),
  normalize: dashboardRoot.normalize,
})

interface BoxParams {
  boxId: string
  expected: number
}

/** The focus user's box with the most collection items directly in it. */
async function busiestBox(ctx: BenchContext): Promise<BoxParams> {
  const rows = await ctx.sql<{ id: string; n: number }>(
    `SELECT box_id AS id, count(*)::int AS n FROM public.items
     WHERE user_id = $1 AND box_id IS NOT NULL AND NOT is_wishlist
     GROUP BY box_id ORDER BY n DESC, box_id LIMIT 1`,
    [ctx.focusUserId]
  )
  if (!rows[0]) throw new Error("setup: the focus user has no boxed items")
  return { boxId: rows[0].id, expected: rows[0].n }
}

function dashboard(ctx: BenchContext) {
  return getDashboardData(ctx.supabase as unknown as SupabaseClient)
}

const folderItems = defineScenario<BoxParams, LoadedItem[]>({
  name: "graph-app-folder-items",
  title: "Items of the busiest box through the app's loader (listFolderItems)",
  notes: `${NOTES} Items with photos and tags, by position.`,
  setup: busiestBox,
  contenders: bothStores(async (ctx, { boxId, expected }: BoxParams) => {
    const rows = await dashboard(ctx).listFolderItems(ctx.focusUserId, boxId, "")
    assertNotTruncated("folder items", rows.length, expected)
    return items(rows as Loose[])
  }),
  normalize: itemFingerprint,
})

const FOLDER_SEARCH = "o"

const folderSearch = defineScenario<BoxParams, LoadedItem[]>({
  name: "graph-app-folder-search",
  title: `Items of the busiest box matching "${FOLDER_SEARCH}" through the app's loader (listFolderItems with search)`,
  notes: `${NOTES} The folder search: ILIKE on name or description, as PostgREST parses the term.`,
  setup: busiestBox,
  contenders: bothStores(async (ctx, { boxId }: BoxParams) =>
    items((await dashboard(ctx).listFolderItems(ctx.focusUserId, boxId, FOLDER_SEARCH)) as Loose[])
  ),
  normalize: itemFingerprint,
})

const wishlistForBox = defineScenario<BoxParams, LoadedItem[]>({
  name: "graph-app-wishlist-for-box",
  title: "Wishlist items targeting the box with the most of them, through the app's loader (listWishlistForBox)",
  notes: `${NOTES} Wishlist items with photos and tags, newest first.`,
  async setup(ctx) {
    const rows = await ctx.sql<{ id: string; n: number }>(
      `SELECT wishlist_target_box_id AS id, count(*)::int AS n FROM public.items
       WHERE user_id = $1 AND wishlist_target_box_id IS NOT NULL AND is_wishlist
       GROUP BY wishlist_target_box_id ORDER BY n DESC, wishlist_target_box_id LIMIT 1`,
      [ctx.focusUserId]
    )
    if (!rows[0]) throw new Error("setup: the focus user has no targeted wishlist items")
    return { boxId: rows[0].id, expected: rows[0].n }
  },
  contenders: bothStores(async (ctx, { boxId, expected }: BoxParams) => {
    const rows = await dashboard(ctx).listWishlistForBox(ctx.focusUserId, boxId)
    assertNotTruncated("wishlist items", rows.length, expected)
    return items(rows as Loose[])
  }),
  normalize: itemFingerprint,
})

const tags = defineScenario<null, Loose[]>({
  name: "graph-app-tags",
  title: "Every tag of the user through the app's loader (listTags)",
  notes: NOTES,
  setup: async () => null,
  contenders: bothStores(async (ctx) => (await dashboard(ctx).listTags(ctx.focusUserId)) as unknown as Loose[]),
  normalize: (rows) => rows.map((tag) => [tag.id, tag.name, tag.color, tag.created_at, tag.updated_at]).sort(byId),
})

// ---------- wishlist page and search ----------

const wishlistPage = defineScenario<{ expected: number }, LoadedItem[]>({
  name: "graph-app-wishlist-page",
  title: "Every wishlist item with photos and tags through the app's loader (listWishlistItems)",
  notes: NOTES,
  async setup(ctx) {
    const rows = await ctx.sql<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.items WHERE user_id = $1 AND is_wishlist",
      [ctx.focusUserId]
    )
    return { expected: rows[0].n }
  },
  contenders: bothStores(async (ctx, { expected }: { expected: number }) => {
    const rows = await getWishlistData(ctx.supabase as never).listWishlistItems(ctx.focusUserId)
    assertNotTruncated("wishlist items", rows.length, expected)
    return items(rows as unknown as Loose[])
  }),
  normalize: itemFingerprint,
})

const SEARCH_TEXT = "golden coin"

const search = defineScenario<{ expected: number }, LoadedItem[]>({
  name: "graph-app-search",
  title: `Search page through the app's loader (searchItems "${SEARCH_TEXT}")`,
  notes: NOTES,
  async setup(ctx) {
    const rows = await ctx.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.items
       WHERE user_id = $1 AND NOT is_wishlist AND (name ILIKE '%' || $2 || '%' OR description ILIKE '%' || $2 || '%')`,
      [ctx.focusUserId, SEARCH_TEXT]
    )
    return { expected: rows[0].n }
  },
  contenders: bothStores(async (ctx, { expected }: { expected: number }) => {
    const rows = await getSearchData(ctx.supabase as unknown as SupabaseClient).searchItems(
      ctx.focusUserId,
      SEARCH_TEXT
    )
    assertNotTruncated("search results", rows.length, expected)
    return items(rows as Loose[])
  }),
  normalize: itemFingerprint,
})

// ---------- subtree and copy ----------

interface SubtreeParams {
  boxId: string
  items: number
}

/**
 * The box whose subtree holds the most items while every read the Supabase
 * loaders make stays under PostgREST's row cap (boxes, items, value points,
 * wishlist items): past it they answer short without an error.
 */
async function largestUncappedSubtree(ctx: BenchContext): Promise<SubtreeParams> {
  const rows = await ctx.sql<{ id: string; items: number }>(
    `WITH RECURSIVE tree AS (
       SELECT id, id AS top FROM public.boxes WHERE user_id = $1
       UNION ALL
       SELECT child.id, tree.top FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
     ),
     per_top AS (
       SELECT tree.top,
         count(DISTINCT tree.id)::int AS boxes,
         (SELECT count(*)::int FROM public.items i WHERE i.user_id = $1 AND i.box_id IN (SELECT t.id FROM tree t WHERE t.top = tree.top)) AS items,
         (SELECT count(*)::int FROM public.items i WHERE i.user_id = $1 AND i.is_wishlist AND i.wishlist_target_box_id IN (SELECT t.id FROM tree t WHERE t.top = tree.top)) AS wishlist,
         (SELECT count(*)::int FROM public.value_history v JOIN public.items i ON i.id = v.item_id
          WHERE i.user_id = $1 AND (i.box_id IN (SELECT t.id FROM tree t WHERE t.top = tree.top)
            OR i.wishlist_target_box_id IN (SELECT t.id FROM tree t WHERE t.top = tree.top))) AS points
       FROM tree GROUP BY tree.top
     )
     SELECT top AS id, items FROM per_top
     WHERE boxes < $2 AND items < $2 AND wishlist < $2 AND points < $2
     ORDER BY items DESC, top LIMIT 1`,
    [ctx.focusUserId, POSTGREST_MAX_ROWS]
  )
  if (!rows[0]) throw new Error("setup: no subtree fits under the PostgREST row cap")
  return { boxId: rows[0].id, items: rows[0].items }
}

type SubtreeResult = Awaited<ReturnType<ReturnType<typeof getSubtreeData>["loadSubtree"]>>

const subtree = defineScenario<SubtreeParams, SubtreeResult>({
  name: "graph-app-subtree",
  title: "A box's whole subtree with items, photos, tags and value history (loadSubtree)",
  notes: `${NOTES} The box is the one whose subtree has the most items while every Supabase read stays under the ${POSTGREST_MAX_ROWS}-row cap.`,
  setup: largestUncappedSubtree,
  contenders: bothStores(async (ctx, { boxId }: SubtreeParams) =>
    getSubtreeData(ctx.supabase as never).loadSubtree(ctx.focusUserId, [boxId])
  ),
  normalize: (result) => ({
    boxes: boxFingerprint(result.boxes),
    items: itemFingerprint(items(result.items)),
    history: result.items
      // Points at the same instant have no defined order on the Supabase path: compare them as a set.
      .map((item) => [
        item.id,
        ((item.value_history as { value: number; recorded_at: string }[]) ?? [])
          .map((point) => `${point.recorded_at} ${cents(point.value)}`)
          .sort(),
      ])
      .sort(byId),
  }),
})

type Trees = Awaited<ReturnType<ReturnType<typeof getCopySource>["loadTrees"]>>

const copyTrees = defineScenario<SubtreeParams, Trees>({
  name: "graph-app-copy-trees",
  title: "What copying a box tree reads (loadTrees)",
  notes: `${NOTES} Same box as graph-app-subtree. Boxes, items and wishlist items in tree order, and every value point oldest first.`,
  setup: largestUncappedSubtree,
  contenders: bothStores(async (ctx, { boxId }: SubtreeParams) =>
    getCopySource(ctx.supabase as never).loadTrees(ctx.focusUserId, [boxId])
  ),
  normalize: (result) => ({
    boxes: result.boxes.map((box) => [box.id, box.parent_box_id, box.name, box.description, box.position]).sort(byId),
    items: result.items
      .map((item) => [
        item.id,
        item.box_id,
        item.position,
        cents(item.current_value),
        item.acquisition_date,
        (item.photos ?? []).length,
      ])
      .sort(byId),
    wishlist: result.wishlistItems
      .map((item) => [item.id, item.wishlist_target_box_id, cents(item.expected_price)])
      .sort(byId),
    history: result.history
      .map((point) => [point.item_id, cents(point.value), point.recorded_at])
      .sort((a, b) => byId(a, b) || String(a[2]).localeCompare(String(b[2])) || Number(a[1]) - Number(b[1])),
  }),
})

// ---------- public reads ----------

type Envelope = { ok?: boolean; data?: Record<string, unknown>; error?: unknown }

async function rpc(ctx: BenchContext, name: string, args: Record<string, unknown>): Promise<Envelope> {
  const { data, error } = await getBackendRpc(ctx.service as never)(name, args)
  if (error) throw new Error(`${name}: ${JSON.stringify(error)}`)
  return data as Envelope
}

/** The envelope without the revision: each store keeps its own counter. */
function withoutRevision(envelope: Envelope): unknown {
  if (!envelope.data) return envelope
  const { revision: _revision, ...data } = envelope.data
  return { ...envelope, data }
}

const publicStats = defineScenario<null, Envelope>({
  name: "graph-app-public-stats",
  title: "Public stats of the whole profile for a guest (sharing_read_stats)",
  notes: `${NOTES} The app calls the SQL function through PostgREST in supabase mode and the graph handler in neo4j mode (getBackendRpc).`,
  setup: async () => null,
  contenders: bothStores((ctx) =>
    rpc(ctx, "sharing_read_stats", {
      p_owner_id: ctx.focusUserId,
      p_viewer_id: null,
      p_box_id: null,
      p_from: null,
      p_to: null,
    })
  ),
  normalize: withoutRevision,
})

type Surface = "boxes" | "items" | "wishlist"

function publicPage(surface: Surface) {
  return defineScenario<null, Envelope>({
    name: `graph-app-public-page-${surface}`,
    title: `First page of the public ${surface} at the profile root for a guest (sharing_read_page)`,
    notes: `${NOTES} 21 rows at most.`,
    setup: async () => null,
    contenders: bothStores((ctx) =>
      rpc(ctx, "sharing_read_page", {
        p_owner_id: ctx.focusUserId,
        p_viewer_id: null,
        p_surface: surface,
        p_parent_id: null,
        p_after_key: null,
        p_expected_revision: null,
      })
    ),
    normalize: withoutRevision,
  })
}

const scenarios = [
  root,
  folderItems,
  folderSearch,
  wishlistForBox,
  tags,
  wishlistPage,
  search,
  subtree,
  copyTrees,
  publicStats,
  publicPage("boxes"),
  publicPage("items"),
  publicPage("wishlist"),
]
export default scenarios
