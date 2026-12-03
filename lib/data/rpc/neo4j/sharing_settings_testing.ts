/**
 * Test-only helpers for the sharing-settings handlers' `*.graph.test.ts`
 * files: build the same fixture for two fresh users, one answered by the SQL
 * function and one by the graph handler, then compare envelopes and
 * collections. Never imported by application code.
 */
import { expect } from "vitest"
import { callGraphRpc } from "@/lib/data/rpc"
import { readRows } from "@/lib/graph/tx"
import {
  comparableSnapshot,
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type CollectionSpec,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"

export type Audience = "private" | "friends" | "public"

export interface SettingsFixture {
  spec: CollectionSpec
  root?: { collection: Audience; wishlist: Audience; financials?: boolean }
  /** Box audiences (and optionally financials), applied in order: parents before children. */
  audiences?: [box: string, collection: Audience, wishlist: Audience, financials?: boolean][]
  /** Make the owner unable to publish, after the audiences are applied. */
  unpublishable?: "sandbox" | "disabled"
  /** user_settings / public_profiles values to start from. */
  settings?: { token?: string; linkEnabled?: boolean; style?: boolean; bio?: string; name?: string }
}

export interface Side {
  role: "sql" | "graph"
  userId: string
  seed: SeededCollection
}

export interface Pair {
  world: ParityWorld
  sql: Side
  graph: Side
}

const worlds: ParityWorld[] = []

export async function cleanupWorlds(): Promise<void> {
  for (const world of worlds.splice(0)) await world.cleanup()
}

export async function applySettingsFixture(
  world: ParityWorld,
  userId: string,
  fixture: SettingsFixture
): Promise<SeededCollection> {
  if (fixture.root) {
    await world.pg.query(
      `UPDATE public.user_settings SET root_collection_visibility = $2, root_wishlist_visibility = $3,
         root_share_financials = $4 WHERE user_id = $1`,
      [userId, fixture.root.collection, fixture.root.wishlist, fixture.root.financials ?? false]
    )
  }
  const seeded = await seedCollection(world, userId, fixture.spec)
  for (const [box, collection, wishlist, financials] of fixture.audiences ?? []) {
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = $2, wishlist_visibility = $3, share_financials = coalesce($4, share_financials) WHERE id = $1",
      [seeded.boxIds[box], collection, wishlist, financials ?? null]
    )
  }
  // createParityWorld names users "Parity <n>"; give both sides the same display name.
  await world.pg.query("UPDATE public.users SET name = $2 WHERE id = $1", [
    userId,
    fixture.settings?.name ?? "Parity Owner",
  ])
  const settings = fixture.settings
  if (settings) {
    await world.pg.query(
      `UPDATE public.user_settings SET wishlist_share_token = coalesce($2, wishlist_share_token),
         wishlist_link_enabled = coalesce($3, wishlist_link_enabled), profile_share_style = coalesce($4, profile_share_style)
       WHERE user_id = $1`,
      [userId, settings.token ?? null, settings.linkEnabled ?? null, settings.style ?? null]
    )
    if (settings.bio !== undefined) {
      await world.pg.query(
        "INSERT INTO public.public_profiles (user_id, bio) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET bio = EXCLUDED.bio",
        [userId, settings.bio]
      )
    }
  }
  if (fixture.unpublishable === "sandbox") {
    // `protect_sandbox_columns` lets only the service role change the flag.
    const { error } = await world.service.from("users").update({ is_sandbox: true }).eq("id", userId)
    if (error) throw error
  } else if (fixture.unpublishable === "disabled") {
    await world.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [userId])
  }
  return seeded
}

/** A world whose first user is answered by SQL and second by the graph, both seeded with `fixture`. */
export async function createPair(fixture: SettingsFixture, extraUsers = 0): Promise<Pair> {
  const world = await createParityWorld({ users: 2 + extraUsers })
  worlds.push(world)
  const [sqlUser, graphUser] = world.users
  const sqlSeed = await applySettingsFixture(world, sqlUser.id, fixture)
  const graphSeed = await applySettingsFixture(world, graphUser.id, fixture)
  await world.syncGraph()
  return {
    world,
    sql: { role: "sql", userId: sqlUser.id, seed: sqlSeed },
    graph: { role: "graph", userId: graphUser.id, seed: graphSeed },
  }
}

export async function postgresRevision(world: ParityWorld, userId: string): Promise<bigint> {
  const result = await world.pg.query("SELECT sharing_revision::text AS revision FROM public.users WHERE id = $1", [
    userId,
  ])
  return BigInt(result.rows[0].revision)
}

export async function graphRevision(userId: string): Promise<bigint> {
  const [row] = await readRows("MATCH (u:User {id: $id}) RETURN toString(u.sharing_revision) AS revision", {
    id: userId,
  })
  return BigInt(row.revision as string)
}

/** Replace a revision in an envelope by its distance from `before`, so two stores compare equal. */
function revisionDelta(envelope: unknown, before: bigint): unknown {
  const parsed = JSON.parse(JSON.stringify(envelope))
  if (parsed?.ok === true && parsed.data && "revision" in parsed.data) {
    expect(parsed.data.revision).toMatch(/^\d+$/)
    const delta = BigInt(parsed.data.revision) - before
    // The SQL bumps once per triggering statement, the graph once per call: both only say "moved forward".
    parsed.data.revision = delta === BigInt(0) ? "unchanged" : delta > BigInt(0) ? "advanced" : "went back"
  }
  return parsed
}

export interface CallOutcome {
  sql: any
  graph: any
  sqlDelta: bigint
  graphDelta: bigint
}

/**
 * Call the SQL function for the SQL user and the graph handler for the graph
 * user with arguments built per side, and assert they agree: same envelope
 * (revisions as "unchanged" / "advanced"), and same collection afterwards. A
 * refusal must leave both the revision and the collection unchanged; a
 * successful write moves the graph revision forward by exactly one.
 */
export async function callBoth(
  pair: Pair,
  name: string,
  build: (side: Side) => Record<string, unknown>,
  options: { write?: boolean } = {}
): Promise<CallOutcome> {
  const { world, sql, graph } = pair
  const sqlBefore = await postgresRevision(world, sql.userId)
  const graphBefore = await graphRevision(graph.userId)
  const graphSnapshotBefore = comparableSnapshot(await snapshotGraph(graph.userId))
  const sqlSnapshotBefore = comparableSnapshot(await snapshotPostgres(world, sql.userId))

  const fromSql = await world.service.rpc(name, build(sql))
  const fromGraph = await callGraphRpc(name, build(graph))
  expect(fromSql.error).toBeNull()
  expect(fromGraph.error).toBeNull()

  const sqlDelta = (await postgresRevision(world, sql.userId)) - sqlBefore
  const graphDelta = (await graphRevision(graph.userId)) - graphBefore
  expect(revisionDelta(fromGraph.data, graphBefore)).toEqual(revisionDelta(fromSql.data, sqlBefore))

  const sqlAfter = comparableSnapshot(await snapshotPostgres(world, sql.userId))
  const graphAfter = comparableSnapshot(await snapshotGraph(graph.userId))
  expect(graphAfter).toEqual(sqlAfter)

  if (fromGraph.data?.ok === true && options.write) {
    expect(sqlDelta > BigInt(0)).toBe(true)
    expect(graphDelta).toBe(BigInt(1))
    expect(fromGraph.data.data.revision).toBe((graphBefore + BigInt(1)).toString())
  } else {
    expect(sqlDelta).toBe(BigInt(0))
    expect(graphDelta).toBe(BigInt(0))
    expect(graphAfter).toEqual(graphSnapshotBefore)
    expect(sqlAfter).toEqual(sqlSnapshotBefore)
  }
  return { sql: fromSql.data, graph: fromGraph.data, sqlDelta, graphDelta }
}

/** The current revision of each side as the string the RPCs take. */
export async function revisions(pair: Pair): Promise<{ sql: string; graph: string }> {
  return {
    sql: (await postgresRevision(pair.world, pair.sql.userId)).toString(),
    graph: (await graphRevision(pair.graph.userId)).toString(),
  }
}

/** Public root; Top > Mid > Low > Leaf, plus a sibling under Top and a second top-level box. */
export const deepTree: SettingsFixture = {
  root: { collection: "public", wishlist: "public", financials: true },
  spec: {
    boxes: [
      {
        name: "Top",
        items: [{ name: "Top wish", is_wishlist: true }],
        children: [
          {
            name: "Mid",
            children: [{ name: "Low", items: [{ name: "Low wish", is_wishlist: true }], children: [{ name: "Leaf" }] }],
          },
          { name: "Sibling" },
        ],
      },
      { name: "Other" },
    ],
  },
  audiences: [
    ["Top", "public", "public", true],
    ["Mid", "public", "friends", true],
    ["Low", "friends", "friends", false],
    ["Leaf", "friends", "private", true],
    ["Sibling", "public", "public", false],
    ["Other", "friends", "public", false],
  ],
}
