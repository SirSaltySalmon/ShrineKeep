import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import { afterAll, describe, expect, it, vi } from "vitest"
import { callGraphRpc } from "@/lib/data/rpc"
import { comparableSnapshot, snapshotGraph } from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import {
  callBoth,
  cleanupWorlds,
  createPair,
  deepTree,
  revisions,
  type Pair,
  type SettingsFixture,
  type Side,
} from "./sharing_settings_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

// The handler writes users.name through the service client; point it at the local PostgREST.
const service = vi.hoisted(() => ({ client: null as SupabaseClient | null }))
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: () => service.client }))

afterAll(cleanupWorlds)

interface Settings {
  nickname?: string | null
  bio?: string | null
  style?: boolean
  rootCollection?: string
  rootFinancials?: boolean
  rootWishlist?: string
  linkEnabled?: boolean
  token?: string | null
  revision?: (current: string) => string | null
  actor?: string | null
}

async function pairFor(fixture: SettingsFixture, extraUsers = 0): Promise<Pair> {
  const pair = await createPair(fixture, extraUsers)
  service.client = pair.world.service
  return pair
}

async function save(pair: Pair, settings: Settings) {
  const current = await revisions(pair)
  return callBoth(pair, "sharing_update_owner_settings", (side: Side) => argsFor(side, settings, current[side.role]), {
    write: true,
  })
}

function argsFor(side: Side, settings: Settings, revision: string): Record<string, unknown> {
  return {
    p_actor_id: settings.actor === undefined ? side.userId : settings.actor,
    p_nickname: settings.nickname === undefined ? "Owner" : settings.nickname,
    p_bio: settings.bio === undefined ? "" : settings.bio,
    p_profile_share_style: settings.style ?? false,
    p_root_collection_visibility: settings.rootCollection ?? "public",
    p_root_share_financials: settings.rootFinancials ?? false,
    p_root_wishlist_visibility: settings.rootWishlist ?? "public",
    p_wishlist_link_enabled: settings.linkEnabled ?? false,
    p_wishlist_share_token: settings.token ?? null,
    p_expected_revision: settings.revision ? settings.revision(revision) : revision,
  }
}

/** The display name in Postgres for both users, and in the graph for the graph user. */
async function names(pair: Pair) {
  const pg = await pair.world.pg.query("SELECT id::text AS id, name FROM public.users WHERE id = ANY($1::uuid[])", [
    [pair.sql.userId, pair.graph.userId],
  ])
  const byId: Record<string, string> = {}
  for (const row of pg.rows) byId[row.id] = row.name
  const [graph] = await readRows("MATCH (u:User {id: $id}) RETURN u.name AS name", { id: pair.graph.userId })
  return { sql: byId[pair.sql.userId], graphInPostgres: byId[pair.graph.userId], graph: graph.name }
}

async function boxStates(pair: Pair): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  type Row = { name: string; collection_visibility: string; wishlist_visibility: string }
  for (const row of comparableSnapshot(await snapshotGraph(pair.graph.userId)).boxes as Row[]) {
    out[row.name] = `${row.collection_visibility}/${row.wishlist_visibility}`
  }
  return out
}

const token = () => `tok_${randomUUID().replace(/-/g, "").slice(0, 12)}`

describe("sharing_update_owner_settings on Neo4j matches the SQL function", () => {
  it("saves display name, bio, style and root values, writing the name to both stores", async () => {
    const pair = await pairFor(deepTree)
    const outcome = await save(pair, { nickname: "  Displayed  ", bio: "plain bio", style: true, rootFinancials: true })
    expect(outcome.graph.data).toMatchObject({
      wishlistShareToken: null,
      wishlistGuestTotalCount: 2,
      wishlistGuestVisibleCount: 1,
    })
    expect(await names(pair)).toEqual({ sql: "Displayed", graphInPostgres: "Displayed", graph: "Displayed" })
    await save(pair, { nickname: null })
    expect(await names(pair)).toEqual({ sql: "", graphInPostgres: "", graph: "" })
    await save(pair, { nickname: "   " })
  })

  it("narrowing the root clamps top-level boxes and, through them, two levels of descendants", async () => {
    const pair = await pairFor(deepTree)
    await save(pair, { rootCollection: "friends", rootWishlist: "friends" })
    expect(await boxStates(pair)).toEqual({
      Top: "friends/friends",
      Mid: "friends/friends",
      Low: "friends/friends",
      Leaf: "friends/private",
      Sibling: "friends/friends",
      Other: "friends/friends",
    })
    const outcome = await save(pair, { rootCollection: "private", rootWishlist: "public" })
    expect(outcome.graph.data.wishlistGuestVisibleCount).toBe(0)
    expect(await boxStates(pair)).toMatchObject({ Top: "private/friends", Leaf: "private/private" })
    // Widening the root again does not widen any box.
    await save(pair, { rootCollection: "public", rootWishlist: "public" })
    expect(await boxStates(pair)).toMatchObject({ Top: "private/friends" })
  })

  it("link toggle: on with a token, off keeps the token, on again keeps the first token", async () => {
    const pair = await pairFor({ spec: {} })
    const first = token()
    const on = await save(pair, { linkEnabled: true, token: first })
    expect(on.graph.data.wishlistShareToken).toBe(first)
    const off = await save(pair, { linkEnabled: false })
    expect(off.graph.data.wishlistShareToken).toBe(first)
    const again = await save(pair, { linkEnabled: true, token: token() })
    expect(again.graph.data.wishlistShareToken).toBe(first)
  })

  it("a token while the link stays off is ignored", async () => {
    const pair = await pairFor({ spec: {} })
    const outcome = await save(pair, { linkEnabled: false, token: token() })
    expect(outcome.graph.data.wishlistShareToken).toBeNull()
  })

  it("an owner who cannot publish may still save an all-private profile", async () => {
    const pair = await pairFor({
      ...deepTree,
      root: { collection: "private", wishlist: "private" },
      audiences: [],
      unpublishable: "sandbox",
    })
    const outcome = await save(pair, {
      nickname: "Quiet",
      bio: "hidden",
      rootCollection: "private",
      rootWishlist: "private",
    })
    expect(outcome.graph.ok).toBe(true)
  })
})

describe("sharing_update_owner_settings on Neo4j: refusals match the SQL function and change nothing", () => {
  it("a stale revision is a revision conflict", async () => {
    const pair = await pairFor(deepTree)
    const outcome = await save(pair, {
      rootCollection: "private",
      revision: (rev) => (BigInt(rev) + BigInt(1)).toString(),
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "revision_conflict", status: 409 } })
  })

  it("publishing as an owner who cannot publish is forbidden", async () => {
    for (const unpublishable of ["sandbox", "disabled"] as const) {
      const pair = await pairFor({ spec: {}, unpublishable })
      for (const settings of [
        { rootCollection: "friends", rootWishlist: "private" },
        { rootCollection: "private", rootWishlist: "private", style: true },
        { rootCollection: "private", rootWishlist: "private", linkEnabled: true, token: token() },
      ]) {
        const outcome = await save(pair, settings)
        expect(outcome.graph).toEqual({ ok: false, error: { code: "mutation_forbidden", status: 403 } })
      }
    }
  })

  it("invalid inputs", async () => {
    const pair = await pairFor({ spec: {} })
    for (const settings of [
      { linkEnabled: true, token: null },
      { bio: null },
      { bio: "b".repeat(501) },
      { nickname: "😀" + "x".repeat(64) },
      { token: "short" },
      { token: "has space in it" },
      { token: "x".repeat(129) },
      { revision: () => "-1" },
      { revision: () => null },
    ] as Settings[]) {
      const outcome = await save(pair, settings)
      expect(outcome.graph).toEqual({ ok: false, error: { code: "invalid_input", status: 400 } })
    }
    // Limits count characters, not UTF-16 units.
    await save(pair, { nickname: "😀".repeat(64), bio: "😀".repeat(500) })
  })

  it("a token another user already has fails as the unique violation, and nothing changes", async () => {
    const pair = await pairFor(deepTree, 1)
    const taken = token()
    const holder = pair.world.users[2].id
    await pair.world.pg.query("UPDATE public.user_settings SET wishlist_share_token = $2 WHERE user_id = $1", [
      holder,
      taken,
    ])
    await pair.world.syncGraph()
    const current = await revisions(pair)
    const graphBefore = comparableSnapshot(await snapshotGraph(pair.graph.userId))
    const settings: Settings = { nickname: "Renamed", rootCollection: "private", linkEnabled: true, token: taken }
    const sql = await pair.world.service.rpc("sharing_update_owner_settings", argsFor(pair.sql, settings, current.sql))
    const graph = await callGraphRpc("sharing_update_owner_settings", argsFor(pair.graph, settings, current.graph))
    expect(sql.error?.code).toBe("23505")
    expect(graph.error?.code).toBe("23505")
    expect(graph.error?.message).toBe(sql.error?.message)
    expect(await revisions(pair)).toEqual(current)
    expect(comparableSnapshot(await snapshotGraph(pair.graph.userId))).toEqual(graphBefore)
    expect((await names(pair)).graph).toBe("Parity Owner")
  })

  it("a null actor needs authentication, an unknown actor is not found, a malformed id fails the cast", async () => {
    const pair = await pairFor({ spec: {} })
    const anonymous = await save(pair, { actor: null })
    expect(anonymous.graph).toEqual({ ok: false, error: { code: "authentication_required", status: 401 } })
    const unknown = argsFor(pair.graph, { actor: randomUUID() }, "1")
    const sql = await pair.world.service.rpc("sharing_update_owner_settings", unknown)
    const graph = await callGraphRpc("sharing_update_owner_settings", unknown)
    expect(graph.data).toEqual(sql.data)
    expect(graph.data).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    for (const patch of [{ p_actor_id: "nope" }, { p_root_wishlist_visibility: "everyone" }]) {
      const args = { ...argsFor(pair.graph, {}, "1"), ...patch }
      expect((await pair.world.service.rpc("sharing_update_owner_settings", args)).error?.code).toBe("22P02")
      expect((await callGraphRpc("sharing_update_owner_settings", args)).error?.code).toBe("22P02")
    }
  })
})
