/**
 * Read-only latency comparison of the two hosted services on the real data:
 * the Supabase project (supabase-js with the service-role key, through
 * PostgREST, exactly as the app's server code reads) against Aura (through
 * `lib/graph`).
 *
 *   node --env-file=.env.local --import tsx bench/cloud/run.ts [--iterations 20] [--warmup 3] [--max-users 50]
 *   npx tsx bench/cloud/run.ts --local        both sides on the local stack, scale-s focus user (NOT cloud numbers)
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and NEO4J_* in
 * cloud mode. For every user who owns at least one box or item, and has been
 * imported into the graph, it times these read paths:
 *
 *   connect      a fresh client's first query (new TCP + TLS each time on both sides)
 *   dashboard    `loadDashboardRootData`            vs one Cypher statement
 *   breadcrumbs  per-level loop (components/breadcrumbs.tsx) on the deepest box vs one traversal
 *   subtree      `countCollectionItemsInBoxSubtrees` on the largest top-level box vs one traversal
 *   stats        `loadBoxStatsSeries(..., "root")`  vs one statement
 *
 * Every path first checks that both sides give the same answer for that user;
 * a path that disagrees is reported and not timed. Calls are interleaved and
 * the order alternates, so drift in the network hits both sides equally.
 *
 * Strictly read-only: only `select` through PostgREST (no RPCs), and Cypher
 * in READ sessions. Prints no keys, URLs, emails or row contents; user ids are
 * shortened to 8 characters. Writes bench/results/cloud-latest.json.
 */
import { deepStrictEqual } from "node:assert"
import http from "node:http"
import https from "node:https"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import neo4j from "neo4j-driver"
import { countCollectionItemsInBoxSubtrees } from "../../lib/api/copy-expand"
import { closeGraphDriver, getGraphDatabase } from "../../lib/graph/driver"
import { mapBox, mapItemWithEmbeds, mapTag, pgDate, pgTimestamp } from "../../lib/graph/mappers"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../../lib/graph/testing/env"
import { createLocalSupabase, signLocalJwt } from "../../lib/graph/testing/local-supabase"
import { readRows } from "../../lib/graph/tx"
import { getDashboardData } from "../../lib/data/dashboard"
import { loadBoxStatsSeries, loadStatsSnapshot, ROOT_STATS_SCOPE } from "../../lib/services/boxes/load-box-stats"
import { loadDashboardRootData } from "../../lib/services/dashboard/load-dashboard-root"
import { countChildBoxesByParent, countDescendantsById, normalizeBox } from "../../lib/sharing/box-editor"
import {
  buildBoxStats,
  groupValueRecordsByItem,
  statsToday,
  type BoxStatsSeries,
} from "../../lib/stats/box-stats-series"
import type { Box, Item, Tag } from "../../lib/types"
import { normalizeItem, sortTagsByColorThenName } from "../../lib/utils"
import { focusUserId } from "../seed/generate"

const here = dirname(fileURLToPath(import.meta.url))
const local = process.argv.includes("--local")

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function numberArgument(name: string, fallback: number): number {
  const raw = argument(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`)
  return value
}

const ITERATIONS = numberArgument("iterations", 20)
const WARMUP = argument("warmup") === "0" ? 0 : numberArgument("warmup", 3)
const MAX_USERS = argument("max-users") ? numberArgument("max-users", 1) : Infinity

type Side = "supabase" | "neo4j"
const SIDES: Side[] = ["supabase", "neo4j"]
type PathName =
  | "connect"
  | "dashboard"
  | "breadcrumbs"
  | "subtree"
  | "stats"
  | "app-root"
  | "app-tree"
  | "app-folder"
  | "app-snapshot"
  | "app-unchanged"
const PATHS: PathName[] = [
  "connect",
  "dashboard",
  "breadcrumbs",
  "subtree",
  "stats",
  "app-root",
  "app-tree",
  "app-folder",
  "app-snapshot",
  "app-unchanged",
]

const PATH_TITLES: Record<PathName, string> = {
  connect: "Fresh client, first query (box count)",
  dashboard: "Dashboard root load: loadDashboardRootData vs one Cypher statement",
  breadcrumbs: "Breadcrumbs of the deepest box: one request per level vs one traversal",
  subtree: "Item count under the largest top-level box: countCollectionItemsInBoxSubtrees vs one traversal",
  stats: 'Whole-collection stats: loadBoxStatsSeries(..., "root") vs one statement',
  "app-root": "App loader both sides: dashboard root (loadDashboardRootData in supabase mode vs neo4j mode)",
  "app-tree": "App loader both sides: whole box tree (loadBoxTree)",
  "app-folder": "App loader both sides: items of the largest top-level box (listFolderItems)",
  "app-snapshot": "App loader both sides: stats snapshot (loadStatsSnapshot; Supabase side pages rows, see note)",
  "app-unchanged": "App loader both sides: stats snapshot when the caller's revision is current",
}

interface Timing {
  min: number
  p50: number
  p95: number
  mean: number
  max: number
  samples: number
}

function summarize(samples: number[]): Timing {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    min: round(sorted[0]),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    max: round(sorted[sorted.length - 1]),
    samples: sorted.length,
  }
}

const short = (id: string) => id.slice(0, 8)

/** An error's message, with anything that looks like a URL removed. Never row contents: neither side puts them in messages for these reads. */
function describeError(error: unknown): string {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error)
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").slice(0, 240)
}

// ---------------------------------------------------------------------------
// Connections

interface Target {
  /** supabase-js as service_role, sharing Node's keep-alive pool: what a warm server instance uses. */
  supabase: SupabaseClient
  /** A new supabase-js client whose every request opens its own connection. */
  freshSupabase(): SupabaseClient
  neo4j: { uri: string; username: string; password: string; database: string }
}

/**
 * A `fetch` that opens a new connection for every request (no keep-alive
 * agent), so the connect path pays TCP + TLS on the Supabase side as a cold
 * server instance does, matching the new Neo4j driver on the other side.
 */
function freshConnectionFetch(rewrite: (url: string) => string = (url) => url): typeof fetch {
  return (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(rewrite(raw))
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    const transport = url.protocol === "https:" ? https : http
    return new Promise<Response>((resolve, reject) => {
      const request = transport.request(url, { method: init?.method ?? "GET", headers, agent: false }, (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("error", reject)
        response.on("end", () => {
          const responseHeaders = new Headers()
          Object.keys(response.headers).forEach((key) => {
            const value = response.headers[key]
            if (Array.isArray(value)) value.forEach((entry) => responseHeaders.append(key, entry))
            else if (value !== undefined) responseHeaders.set(key, value)
          })
          const body = Buffer.concat(chunks)
          const status = response.statusCode ?? 500
          const empty = body.length === 0 || status === 204 || status === 304
          resolve(new Response(empty ? null : body, { status, headers: responseHeaders }))
        })
      })
      request.on("error", reject)
      if (init?.body !== undefined && init.body !== null) request.write(init.body as string)
      request.end()
    })
  }
}

const NO_SESSION = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }

function localTarget(): Target {
  pointGraphAtLocalStack()
  const serviceToken = signLocalJwt({ role: "service_role" })
  // A bare PostgREST serves at "/"; supabase-js asks for "/rest/v1/...".
  const rewrite = (url: string) => url.replace("/rest/v1", "")
  return {
    supabase: createLocalSupabase("service_role"),
    freshSupabase: () =>
      createClient(LOCAL_STACK.postgrestUrl, serviceToken, {
        auth: NO_SESSION,
        global: { fetch: freshConnectionFetch(rewrite) },
      }),
    neo4j: { ...LOCAL_STACK.neo4j },
  }
}

function cloudTarget(): Target {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  const missing = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEO4J_URI",
    "NEO4J_USERNAME",
    "NEO4J_PASSWORD",
  ].filter((name) => !process.env[name])
  if (!url || !key || missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(", ")}. Run with: node --env-file=.env.local --import tsx bench/cloud/run.ts (or --local).`
    )
  }
  return {
    supabase: createClient(url, key, { auth: NO_SESSION }),
    freshSupabase: () => createClient(url, key, { auth: NO_SESSION, global: { fetch: freshConnectionFetch() } }),
    neo4j: {
      uri: process.env.NEO4J_URI!,
      username: process.env.NEO4J_USERNAME!,
      password: process.env.NEO4J_PASSWORD!,
      database: getGraphDatabase(),
    },
  }
}

// ---------------------------------------------------------------------------
// Discovery (not timed)

/** Every row of a select, page by page (PostgREST caps a response at 1000 rows). */
async function selectAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>
): Promise<T[]> {
  const rows: T[] = []
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + 999)
    if (error) throw error
    const batch = data ?? []
    for (const row of batch) rows.push(row)
    if (batch.length < 1000) return rows
  }
}

async function headCount(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count, error } = await query
  if (error) throw error
  return count ?? 0
}

async function discoverUsers(target: Target): Promise<{ ids: string[]; skippedNotInGraph: number }> {
  const candidates = local
    ? [focusUserId("s")]
    : (
        await selectAll<{ id: string }>((from, to) =>
          target.supabase.from("users").select("id").order("id").range(from, to)
        )
      ).map((row) => row.id)
  const owners: string[] = []
  for (const id of candidates) {
    const boxes = await headCount(
      target.supabase.from("boxes").select("id", { count: "exact", head: true }).eq("user_id", id)
    )
    const items =
      boxes > 0
        ? 1
        : await headCount(target.supabase.from("items").select("id", { count: "exact", head: true }).eq("user_id", id))
    if (boxes > 0 || items > 0) owners.push(id)
  }
  const present = await readRows("UNWIND $ids AS id MATCH (u:User {id: id}) RETURN u.id AS id", { ids: owners })
  const inGraph = new Set(present.map((row) => row.id as string))
  const ids = owners.filter((id) => inGraph.has(id))
  return { ids: ids.slice(0, MAX_USERS), skippedNotInGraph: owners.length - ids.length }
}

interface UserInputs {
  boxCount: number
  deepestBoxId: string | null
  deepestDepth: number
  largestRootBoxId: string | null
}

async function userInputs(target: Target, userId: string): Promise<UserInputs> {
  const tree = await selectAll<{ id: string; parent_box_id: string | null }>((from, to) =>
    target.supabase.from("boxes").select("id, parent_box_id").eq("user_id", userId).order("id").range(from, to)
  )
  const parentOf = new Map<string, string | null>()
  tree.forEach((box) => parentOf.set(box.id, box.parent_box_id))
  const depthOf = (id: string): number => {
    let depth = 0
    let current = parentOf.get(id) ?? null
    while (current && depth <= tree.length) {
      depth++
      current = parentOf.get(current) ?? null
    }
    return depth
  }
  let deepestBoxId: string | null = null
  let deepestDepth = -1
  tree.forEach((box) => {
    const depth = depthOf(box.id)
    if (depth > deepestDepth || (depth === deepestDepth && deepestBoxId !== null && box.id < deepestBoxId)) {
      deepestDepth = depth
      deepestBoxId = box.id
    }
  })
  const descendants = countDescendantsById(tree)
  let largestRootBoxId: string | null = null
  tree
    .filter((box) => !box.parent_box_id)
    .forEach((box) => {
      if (largestRootBoxId === null) {
        largestRootBoxId = box.id
        return
      }
      const mine = descendants[box.id] ?? 0
      const best = descendants[largestRootBoxId] ?? 0
      if (mine > best || (mine === best && box.id < largestRootBoxId)) largestRootBoxId = box.id
    })
  return { boxCount: tree.length, deepestBoxId, deepestDepth: Math.max(0, deepestDepth), largestRootBoxId }
}

// ---------------------------------------------------------------------------
// The read paths. Each returns an answer `normalize` reduces to what must match.

type Answer = unknown
type Call = () => Promise<Answer>

const round2 = (value: unknown) =>
  value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100

async function connectSupabase(target: Target, userId: string): Promise<number> {
  return headCount(
    target.freshSupabase().from("boxes").select("id", { count: "exact", head: true }).eq("user_id", userId)
  )
}

async function connectNeo4j(target: Target, userId: string): Promise<number> {
  const driver = neo4j.driver(target.neo4j.uri, neo4j.auth.basic(target.neo4j.username, target.neo4j.password), {
    disableLosslessIntegers: true,
    userAgent: "shrinekeep-cloud-bench",
  })
  try {
    const session = driver.session({ database: target.neo4j.database, defaultAccessMode: neo4j.session.READ })
    try {
      const result = await session.run("MATCH (b:Box {user_id: $userId}) RETURN count(b) AS n", { userId })
      return result.records[0].get("n") as number
    } finally {
      await session.close()
    }
  } finally {
    await driver.close()
  }
}

/** The props the run compares: the box tree and seed fields are left out. */
type DashboardData = Omit<
  Awaited<ReturnType<typeof loadDashboardRootData>>,
  "boxTree" | "serverRenderedAt" | "loadFailed"
>

const DASHBOARD_CYPHER = `
MATCH (u:User {id: $userId})
RETURN
  COLLECT { MATCH (u)-[:ROOT_BOX]->(b:Box) RETURN b ORDER BY b.position, b.id } AS boxes,
  COLLECT {
    MATCH (u)-[:ROOT_ITEM]->(i:Item)
    RETURN {
      i: i,
      photos: COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id },
      tags: COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) RETURN t ORDER BY t.name, t.id }
    } ORDER BY i.position, i.id
  } AS items,
  COLLECT { MATCH (u)-[:OWNS]->(t:Tag) RETURN t } AS tags,
  COLLECT {
    MATCH (u)-[:OWNS]->(c:Box)
    OPTIONAL MATCH (c)-[:CHILD_OF]->(parent:Box)
    RETURN {id: c.id, parent_box_id: parent.id}
  } AS tree`

/** The same object `loadDashboardRootData` builds, from one statement. */
async function dashboardNeo4j(userId: string): Promise<DashboardData> {
  const [row] = await readRows(DASHBOARD_CYPHER, { userId })
  if (!row) throw new Error("user not in graph")
  const tree = row.tree as { id: string; parent_box_id: string | null }[]
  const descendantCounts = countDescendantsById(tree)
  return {
    initialBoxes: (row.boxes as unknown[]).map((node) =>
      normalizeBox(mapBox(node, null) as unknown as Box, descendantCounts)
    ),
    initialItems: (row.items as Record<string, unknown>[]).map(
      (entry) =>
        normalizeItem(mapItemWithEmbeds({ ...entry, box_id: null, wishlist_target_box_id: null })) as unknown as Item
    ),
    initialTags: sortTagsByColorThenName((row.tags as unknown[]).map((node) => mapTag(node) as unknown as Tag)),
    descendantCounts,
    childBoxCounts: countChildBoxesByParent(tree),
  }
}

const byPositionThenId = (a: { position?: unknown; id: string }, b: { position?: unknown; id: string }) =>
  Number(a.position ?? 0) - Number(b.position ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function sortedEntries(record: Record<string, number>): [string, number][] {
  return Object.keys(record)
    .sort()
    .map((key) => [key, record[key]] as [string, number])
}

function normalizeDashboard(data: DashboardData) {
  return {
    boxes: data.initialBoxes
      .slice()
      .sort(byPositionThenId)
      .map((box) => ({
        id: box.id,
        position: box.position ?? null,
        descendants: (box as Box & { descendant_count: number }).descendant_count,
        updated: box.updated_at,
      })),
    items: (data.initialItems as unknown as (Item & { photos?: { id: string }[]; tags?: { id: string }[] })[])
      .slice()
      .sort(byPositionThenId)
      .map((item) => ({
        id: item.id,
        value: round2(item.current_value),
        photos: (item.photos ?? []).map((photo) => photo.id).sort(),
        tags: (item.tags ?? []).map((tag) => tag.id).sort(),
        updated: item.updated_at,
      })),
    tags: data.initialTags.map((tag) => tag.id),
    descendantCounts: sortedEntries(data.descendantCounts),
    childBoxCounts: sortedEntries(data.childBoxCounts),
  }
}

/** components/breadcrumbs.tsx: one request per level, from the box up to the root. */
async function breadcrumbsSupabase(target: Target, userId: string, boxId: string): Promise<string[]> {
  const chain: string[] = []
  let currentId: string | null = boxId
  while (currentId) {
    const { data, error } = (await target.supabase
      .from("boxes")
      .select("*")
      .eq("id", currentId)
      .eq("user_id", userId)
      .single()) as {
      data: Box | null
      error: unknown
    }
    if (error) throw error
    if (!data) break
    chain.unshift(data.id)
    currentId = data.parent_box_id || null
  }
  return chain
}

async function breadcrumbsNeo4j(userId: string, boxId: string): Promise<string[]> {
  const rows = await readRows(
    `MATCH path = (:Box {id: $boxId, user_id: $userId})-[:CHILD_OF]->*(top:Box)
     WHERE NOT (top)-[:CHILD_OF]->(:Box)
     RETURN reverse(nodes(path)) AS chain`,
    { boxId, userId }
  )
  if (rows.length === 0) return []
  const chain = rows[0].chain as unknown[]
  // Mapped as the app would map them, so the timing includes building the Box rows.
  return chain.map(
    (node, index) => mapBox(node, index === 0 ? null : (plainId(chain[index - 1]) as string)).id as string
  )
}

function plainId(node: unknown): unknown {
  return (node as { properties: { id: unknown } }).properties.id
}

async function subtreeNeo4j(userId: string, boxId: string): Promise<number> {
  const rows = await readRows(
    `MATCH (:Box {id: $boxId, user_id: $userId})<-[:CHILD_OF]-*(b:Box)
     MATCH (i:Item {user_id: $userId})-[:IN_BOX]->(b)
     WHERE NOT coalesce(i.is_wishlist, false)
     RETURN count(i) AS n`,
    { boxId, userId }
  )
  return rows[0].n as number
}

// ---------------------------------------------------------------------------
// The app's own loaders on each side. The paths above compare the app's
// Supabase loader with a hand-written Cypher statement; these run the same
// loader in supabase mode and in neo4j mode, which is what the app would do.
//
// The Supabase side reads as service_role, so it cannot call the
// `stats_snapshot` SQL function (the function serves only the signed-in user,
// `auth.uid()`): "app-snapshot" pages the rows instead, which is the slower of
// the app's two Supabase paths. "app-unchanged" on that side is one read of
// the owner's revision.

/** Run a loader against one store. Calls run one at a time, so the switch cannot leak. */
async function onBackend<T>(backend: Side, work: () => Promise<T>): Promise<T> {
  const before = process.env.DATA_BACKEND
  process.env.DATA_BACKEND = backend
  try {
    return await work()
  } finally {
    if (before === undefined) delete process.env.DATA_BACKEND
    else process.env.DATA_BACKEND = before
  }
}

const sortedIds = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort()

async function appTree(target: Target, side: Side, userId: string) {
  const result = await onBackend(side, () => getDashboardData(target.supabase).loadBoxTree(userId))
  if (result.status !== "ok") throw new Error(`box tree answered ${result.status}`)
  return result.boxes
    .map((box): [string, string | null] => [box.id, box.parent_box_id ?? null])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

async function appFolder(target: Target, side: Side, userId: string, boxId: string) {
  return sortedIds(await onBackend(side, () => getDashboardData(target.supabase).listFolderItems(userId, boxId, "")))
}

async function appSnapshot(
  target: Target,
  side: Side,
  userId: string,
  today: string,
  haveRevision: string | null = null
) {
  return onBackend(side, () => loadStatsSnapshot(target.supabase as never, userId, { today, rpc: false, haveRevision }))
}

function normalizeSnapshot(answer: Answer): unknown {
  const result = answer as Awaited<ReturnType<typeof loadStatsSnapshot>>
  // The two stores count revisions separately; everything else must match.
  return result.status === "ok" ? { ...result.snapshot, revision: null } : result
}

async function statsSupabase(target: Target, userId: string, today: string): Promise<BoxStatsSeries | undefined> {
  const series = await loadBoxStatsSeries(target.supabase as never, userId, ROOT_STATS_SCOPE, { today })
  return series.get(ROOT_STATS_SCOPE)
}

async function statsNeo4j(userId: string, today: string): Promise<BoxStatsSeries> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     WHERE NOT coalesce(i.is_wishlist, false)
     RETURN i.id AS id, i.current_value AS current_value, i.acquisition_date AS acquisition_date, i.acquisition_price AS acquisition_price,
       COLLECT { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN {value: v.value, recorded_at: v.recorded_at} } AS history`,
    { userId }
  )
  const items = rows.map((row) => ({
    id: row.id as string,
    current_value: (row.current_value as number | null) ?? null,
    acquisition_date: pgDate(row.acquisition_date),
    acquisition_price: (row.acquisition_price as number | null) ?? null,
  }))
  const records: { item_id: string; value: number; recorded_at: string }[] = []
  rows.forEach((row) => {
    ;(row.history as { value: number; recorded_at: unknown }[]).forEach((point) =>
      records.push({
        item_id: row.id as string,
        value: point.value,
        recorded_at: pgTimestamp(point.recorded_at) as string,
      })
    )
  })
  return buildBoxStats(items, groupValueRecordsByItem(records), today)
}

function normalizeStats(series: BoxStatsSeries | undefined) {
  if (!series) return null
  return {
    currentValue: round2(series.currentValue),
    totalAcquisition: round2(series.totalAcquisition),
    valueHistory: series.valueHistory.map((point) => [point.date, round2(point.value)]),
    acquisitionHistory: series.acquisitionHistory.map((point) => [point.date, round2(point.cumulativeAcquisition)]),
  }
}

// ---------------------------------------------------------------------------
// Runner

interface PathResult {
  status: "ok" | "mismatch" | "error" | "skipped"
  detail?: string
  timings: Partial<Record<Side, Timing>>
}

interface UserResult {
  user: string
  boxes: number
  deepestDepth: number
  paths: Partial<Record<PathName, PathResult>>
}

/** The first top-level field where two normalised answers differ. Names the field only, never the values. */
function firstDifference(a: unknown, b: unknown): string {
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a)) {
    const keys = Array.from(new Set(Object.keys(a as object).concat(Object.keys(b as object))))
    for (const key of keys) {
      try {
        deepStrictEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
      } catch {
        return `field "${key}" differs`
      }
    }
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return `lengths ${a.length} vs ${b.length}`
  return "answers differ"
}

async function measure(calls: Record<Side, Call>, normalize: (answer: Answer) => unknown): Promise<PathResult> {
  const answers: Partial<Record<Side, unknown>> = {}
  for (const side of SIDES) {
    try {
      answers[side] = JSON.parse(JSON.stringify(normalize(await calls[side]()) ?? null))
    } catch (error) {
      return { status: "error", detail: `${side}: ${describeError(error)}`, timings: {} }
    }
  }
  try {
    deepStrictEqual(answers.neo4j, answers.supabase)
  } catch {
    return {
      status: "mismatch",
      detail: `neo4j disagrees with supabase: ${firstDifference(answers.supabase, answers.neo4j)}`,
      timings: {},
    }
  }
  const samples: Record<Side, number[]> = { supabase: [], neo4j: [] }
  let current: Side = "supabase"
  try {
    for (let round = 0; round < WARMUP; round++) {
      for (const side of SIDES) {
        current = side
        await calls[side]()
      }
    }
    for (let round = 0; round < ITERATIONS; round++) {
      const order = round % 2 === 0 ? SIDES : SIDES.slice().reverse()
      for (const side of order) {
        current = side
        const started = performance.now()
        await calls[side]()
        samples[side].push(performance.now() - started)
      }
    }
  } catch (error) {
    // One dropped connection costs this path for this user, not the whole run.
    return { status: "error", detail: `${current} failed while timing: ${describeError(error)}`, timings: {} }
  }
  return { status: "ok", timings: { supabase: summarize(samples.supabase), neo4j: summarize(samples.neo4j) } }
}

async function main() {
  const target = local ? localTarget() : cloudTarget()
  const mode = local ? "local" : "cloud"
  const banner = local
    ? "LOCAL MODE: both sides are the local Docker stack (PostgREST + Postgres vs Neo4j). These are NOT cloud numbers."
    : "CLOUD MODE: Supabase project (supabase-js, service role) vs Aura (lib/graph). Read-only."
  console.log(banner)
  const today = statsToday()
  const started = Date.now()
  const { ids, skippedNotInGraph } = await discoverUsers(target)
  console.log(
    `Users with boxes or items, present in both stores: ${ids.length}${skippedNotInGraph ? ` (${skippedNotInGraph} not in the graph, skipped)` : ""}`
  )
  console.log(`Iterations per path per user: ${ITERATIONS} after ${WARMUP} warm-up round(s).`)

  const users: UserResult[] = []
  const pooled: Record<PathName, Record<Side, number[]>> = {} as Record<PathName, Record<Side, number[]>>
  PATHS.forEach((path) => (pooled[path] = { supabase: [], neo4j: [] }))
  const mismatches: string[] = []

  for (const userId of ids) {
    const inputs = await userInputs(target, userId)
    const result: UserResult = {
      user: short(userId),
      boxes: inputs.boxCount,
      deepestDepth: inputs.deepestDepth,
      paths: {},
    }
    // Each store's current revision for this user, for the "nothing changed" path.
    const revisions: Record<Side, string | null> = { supabase: null, neo4j: null }
    for (const side of SIDES) {
      try {
        const first = await appSnapshot(target, side, userId, today)
        revisions[side] = first.status === "ok" ? first.snapshot.revision : null
      } catch {
        revisions[side] = null
      }
    }
    const plans: Record<PathName, { calls: Record<Side, Call>; normalize: (answer: Answer) => unknown } | null> = {
      connect: {
        calls: { supabase: () => connectSupabase(target, userId), neo4j: () => connectNeo4j(target, userId) },
        normalize: (answer) => answer,
      },
      dashboard: {
        calls: {
          supabase: () => loadDashboardRootData(target.supabase as never, userId),
          neo4j: () => dashboardNeo4j(userId),
        },
        normalize: (answer) => normalizeDashboard(answer as DashboardData),
      },
      breadcrumbs: inputs.deepestBoxId
        ? {
            calls: {
              supabase: () => breadcrumbsSupabase(target, userId, inputs.deepestBoxId!),
              neo4j: () => breadcrumbsNeo4j(userId, inputs.deepestBoxId!),
            },
            normalize: (answer) => answer,
          }
        : null,
      subtree: inputs.largestRootBoxId
        ? {
            calls: {
              supabase: () =>
                countCollectionItemsInBoxSubtrees(target.supabase as never, userId, [inputs.largestRootBoxId!]),
              neo4j: () => subtreeNeo4j(userId, inputs.largestRootBoxId!),
            },
            normalize: (answer) => answer,
          }
        : null,
      stats: {
        calls: { supabase: () => statsSupabase(target, userId, today), neo4j: () => statsNeo4j(userId, today) },
        normalize: (answer) => normalizeStats(answer as BoxStatsSeries | undefined),
      },
      "app-root": {
        calls: {
          supabase: () => onBackend("supabase", () => loadDashboardRootData(target.supabase as never, userId)),
          neo4j: () => onBackend("neo4j", () => loadDashboardRootData(target.supabase as never, userId)),
        },
        normalize: (answer) => normalizeDashboard(answer as DashboardData),
      },
      "app-tree": {
        calls: { supabase: () => appTree(target, "supabase", userId), neo4j: () => appTree(target, "neo4j", userId) },
        normalize: (answer) => answer,
      },
      "app-folder": inputs.largestRootBoxId
        ? {
            calls: {
              supabase: () => appFolder(target, "supabase", userId, inputs.largestRootBoxId!),
              neo4j: () => appFolder(target, "neo4j", userId, inputs.largestRootBoxId!),
            },
            normalize: (answer) => answer,
          }
        : null,
      "app-snapshot": {
        calls: {
          supabase: () => appSnapshot(target, "supabase", userId, today),
          neo4j: () => appSnapshot(target, "neo4j", userId, today),
        },
        normalize: normalizeSnapshot,
      },
      "app-unchanged":
        revisions.supabase && revisions.neo4j
          ? {
              calls: {
                supabase: () => appSnapshot(target, "supabase", userId, today, revisions.supabase),
                neo4j: () => appSnapshot(target, "neo4j", userId, today, revisions.neo4j),
              },
              normalize: (answer) => (answer as { status: string }).status,
            }
          : null,
    }
    const line: string[] = []
    for (const path of PATHS) {
      const plan = plans[path]
      if (!plan) {
        result.paths[path] = { status: "skipped", detail: "nothing to read for this user", timings: {} }
        line.push(`${path} n/a`)
        continue
      }
      const measured = await measure(plan.calls, plan.normalize)
      result.paths[path] = measured
      if (measured.status === "ok") {
        line.push(`${path} ${measured.timings.supabase!.p50}/${measured.timings.neo4j!.p50}ms`)
      } else {
        line.push(`${path} ${measured.status.toUpperCase()}`)
        mismatches.push(`${short(userId)} ${path}: ${measured.status}: ${measured.detail}`)
      }
    }
    users.push(result)
    console.log(
      `[${short(userId)}] boxes ${inputs.boxCount}, depth ${inputs.deepestDepth}: ${line.join(", ")} (supabase/neo4j p50)`
    )
  }

  // Across users: the distribution of each user's p50, so one big collection does not dominate.
  type Basis = "single-user" | "per-user-medians"
  const summary: Partial<
    Record<PathName, { users: number; basis: Basis; supabase: Timing; neo4j: Timing; neo4jSpeedup: number }>
  > = {}
  PATHS.forEach((path) => {
    const okUsers = users.filter((user) => user.paths[path]?.status === "ok")
    if (okUsers.length === 0) return
    SIDES.forEach((side) => okUsers.forEach((user) => pooled[path][side].push(user.paths[path]!.timings[side]!.p50)))
    // With one user, its own distribution says more than a "distribution" of one median.
    const supabase = okUsers.length === 1 ? okUsers[0].paths[path]!.timings.supabase! : summarize(pooled[path].supabase)
    const graph = okUsers.length === 1 ? okUsers[0].paths[path]!.timings.neo4j! : summarize(pooled[path].neo4j)
    summary[path] = {
      users: okUsers.length,
      basis: okUsers.length === 1 ? "single-user" : "per-user-medians",
      supabase,
      neo4j: graph,
      neo4jSpeedup: Math.round((supabase.p50 / graph.p50) * 100) / 100,
    }
  })

  console.log(`\n${banner}`)
  console.log("| Path | Users | Supabase p50 / p95 (ms) | Neo4j p50 / p95 (ms) | Neo4j speed-up |")
  console.log("|---|---|---|---|---|")
  PATHS.forEach((path) => {
    const row = summary[path]
    if (!row) console.log(`| ${path} | 0 | n/a | n/a | |`)
    else
      console.log(
        `| ${path} | ${row.users} | ${row.supabase.p50} / ${row.supabase.p95} | ${row.neo4j.p50} / ${row.neo4j.p95} | ${row.neo4jSpeedup}x |`
      )
  })
  if (mismatches.length > 0) console.log(`\nNot timed:\n  ${mismatches.join("\n  ")}`)

  const payload = {
    generatedAt: new Date().toISOString(),
    mode,
    note: local
      ? "Local Docker stack on both sides with the synthetic scale-s focus user. Not cloud numbers."
      : "Supabase project vs Aura, real data, read-only.",
    node: process.version,
    iterations: ITERATIONS,
    warmup: WARMUP,
    today,
    durationSeconds: Math.round((Date.now() - started) / 1000),
    skippedNotInGraph,
    paths: PATHS.map((path) => ({ path, title: PATH_TITLES[path] })),
    summary,
    users,
  }
  const outDir = join(here, "..", "results")
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, "cloud-latest.json"), JSON.stringify(payload, null, 2))
  console.log(`\nWrote bench/results/cloud-latest.json (${mode} mode).`)
  if (mismatches.length > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(describeError(error))
    process.exitCode = 1
  })
  .finally(() => closeGraphDriver())
