import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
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
import { readRows, writeRows } from "@/lib/graph/tx"
import { callGraphRpc } from "@/lib/data/rpc"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

type Audience = "private" | "friends" | "public"
type Mode = "delete-all" | "move-up"

interface Fixture {
  spec: CollectionSpec
  root?: { collection: Audience; wishlist: Audience }
  /** Box audiences, applied in order (parents before children). */
  audiences?: [box: string, collection: Audience, wishlist: Audience][]
}

const worlds: ParityWorld[] = []

afterAll(async () => {
  for (const world of worlds) await world.cleanup()
})

async function applyFixture(world: ParityWorld, userId: string, fixture: Fixture): Promise<SeededCollection> {
  if (fixture.root) {
    await world.pg.query(
      "UPDATE public.user_settings SET root_collection_visibility = $2, root_wishlist_visibility = $3 WHERE user_id = $1",
      [userId, fixture.root.collection, fixture.root.wishlist]
    )
  }
  const seeded = await seedCollection(world, userId, fixture.spec)
  for (const [box, collection, wishlist] of fixture.audiences ?? []) {
    await world.pg.query("UPDATE public.boxes SET collection_visibility = $2, wishlist_visibility = $3 WHERE id = $1", [
      seeded.boxIds[box],
      collection,
      wishlist,
    ])
  }
  return seeded
}

/** Generated ids to names, so results from two users with the same fixture compare equal. */
async function idNames(world: ParityWorld, userId: string, seeded: SeededCollection): Promise<Record<string, string>> {
  const names: Record<string, string> = { [userId]: "USER" }
  for (const name of Object.keys(seeded.boxIds)) names[seeded.boxIds[name]] = `box:${name}`
  for (const name of Object.keys(seeded.itemIds)) names[seeded.itemIds[name]] = `item:${name}`
  const photos = await world.pg.query(
    "SELECT p.id::text AS id, p.storage_path FROM public.photos p JOIN public.items i ON i.id = p.item_id WHERE i.user_id = $1",
    [userId]
  )
  for (const row of photos.rows) names[row.id] = `photo:${row.storage_path}`
  return names
}

function normalizeResult(result: unknown, names: Record<string, string>): unknown {
  let text = JSON.stringify(result)
  // Photo ids first: their replacement embeds the storage path, which holds the user and item ids.
  const keys = Object.keys(names).sort(
    (a, b) => (names[a].startsWith("photo:") ? -1 : 0) - (names[b].startsWith("photo:") ? -1 : 0)
  )
  for (const id of keys) text = text.split(id).join(names[id])
  const parsed = JSON.parse(text)
  if (parsed?.ok === true) {
    expect(parsed.data.revision).toMatch(/^\d+$/)
    parsed.data.revision = "<revision>"
    parsed.data.photos = [...parsed.data.photos].sort((a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1))
  }
  return parsed
}

async function graphRevision(userId: string): Promise<string> {
  const [row] = await readRows("MATCH (u:User {id: $id}) RETURN toString(u.sharing_revision) AS revision", {
    id: userId,
  })
  return row.revision as string
}

/**
 * Build the fixture for two fresh users, run the SQL function for one and the
 * graph handler for the synced copy of the other, and compare the results
 * and the resulting collections.
 */
async function differential(fixture: Fixture, select: string[], mode: Mode) {
  const world = await createParityWorld({ users: 2 })
  worlds.push(world)
  const [sqlUser, graphUser] = world.users
  const sqlSeed = await applyFixture(world, sqlUser.id, fixture)
  const graphSeed = await applyFixture(world, graphUser.id, fixture)
  await world.syncGraph()
  const sqlNames = await idNames(world, sqlUser.id, sqlSeed)
  const graphNames = await idNames(world, graphUser.id, graphSeed)

  const before = await graphRevision(graphUser.id)
  const sql = await world.service.rpc("sharing_delete_boxes", {
    p_actor_id: sqlUser.id,
    p_box_ids: select.map((name) => sqlSeed.boxIds[name]),
    p_mode: mode,
  })
  const graph = await callGraphRpc("sharing_delete_boxes", {
    p_actor_id: graphUser.id,
    p_box_ids: select.map((name) => graphSeed.boxIds[name]),
    p_mode: mode,
  })
  expect(sql.error).toBeNull()
  expect(graph.error).toBeNull()
  expect(normalizeResult(graph.data, graphNames)).toEqual(normalizeResult(sql.data, sqlNames))
  if (graph.data?.ok) {
    expect(BigInt(graph.data.data.revision)).toBe(BigInt(before) + BigInt(1))
    expect(await graphRevision(graphUser.id)).toBe(graph.data.data.revision)
  }

  const fromSql = comparableSnapshot(await snapshotPostgres(world, sqlUser.id))
  const fromGraph = comparableSnapshot(await snapshotGraph(graphUser.id))
  expect(fromGraph).toEqual(fromSql)
  return { sql: sql.data, graph: graph.data, snapshot: fromGraph }
}

const nested: Fixture = {
  root: { collection: "public", wishlist: "public" },
  spec: {
    tags: [{ name: "Rare" }, { name: "Mint", color: "green" }],
    boxes: [
      {
        name: "Shelf",
        items: [
          {
            name: "Shelf card",
            current_value: 12,
            tags: ["Rare"],
            photos: 2,
            values: [
              { value: 10, recorded_at: "2026-01-01T00:00:00Z" },
              { value: 12, recorded_at: "2026-02-01T00:00:00Z" },
            ],
          },
          { name: "Shelf wish", is_wishlist: true, expected_price: 30 },
        ],
        children: [
          {
            name: "Drawer",
            items: [
              {
                name: "Drawer coin",
                tags: ["Rare", "Mint"],
                photos: 1,
                values: [{ value: 3, recorded_at: "2026-03-01T00:00:00Z" }],
              },
              { name: "Drawer wish", is_wishlist: true },
            ],
            children: [
              {
                name: "Pocket",
                items: [
                  { name: "Pocket pin", photos: 1 },
                  { name: "Pocket wish", is_wishlist: true },
                ],
                children: [{ name: "Lining", items: [{ name: "Lining thread" }] }],
              },
            ],
          },
          { name: "Side", items: [{ name: "Side stamp", tags: ["Mint"] }] },
        ],
      },
      {
        name: "Cabinet",
        items: [{ name: "Cabinet figure", photos: 1 }],
        children: [{ name: "Tray", items: [{ name: "Tray wish", is_wishlist: true }] }],
      },
      { name: "Bystander", items: [{ name: "Bystander item", photos: 1, tags: ["Rare"] }] },
    ],
    rootItems: [{ name: "Loose coin" }, { name: "Loose wish", is_wishlist: true }],
  },
  audiences: [
    ["Shelf", "public", "public"],
    ["Drawer", "friends", "friends"],
    ["Pocket", "friends", "private"],
    ["Side", "public", "friends"],
    ["Cabinet", "friends", "public"],
    ["Tray", "private", "friends"],
  ],
}

describe("sharing_delete_boxes on Neo4j matches the SQL function", () => {
  it("delete-all: a nested subtree, with items, photos, tags, value history and detached wishlists", async () => {
    const { graph, snapshot } = await differential(nested, ["Drawer"], "delete-all")
    expect(graph.data.deletedCount).toBe(1)
    expect(graph.data.photos).toHaveLength(2)
    const items = snapshot.items as {
      name: string
      wishlist_target: string | null
      wishlist_detached_visibility: string | null
    }[]
    expect(items.find((item) => item.name === "Drawer wish")).toMatchObject({
      wishlist_target: null,
      wishlist_detached_visibility: "friends",
    })
    expect(items.find((item) => item.name === "Pocket wish")).toMatchObject({
      wishlist_target: null,
      wishlist_detached_visibility: "private",
    })
    expect(items.find((item) => item.name === "Drawer coin")).toBeUndefined()
  })

  it("delete-all: several roots in one call, including a box and its own descendant", async () => {
    const { graph } = await differential(nested, ["Shelf", "Pocket", "Cabinet", "Shelf"], "delete-all")
    expect(graph.data.deletedCount).toBe(3)
    expect(graph.data.photos).toHaveLength(5)
  })

  it("move-up: to a surviving ancestor, items and wishlist targets follow", async () => {
    const { snapshot } = await differential(nested, ["Drawer"], "move-up")
    const boxes = snapshot.boxes as { name: string; parent: string | null }[]
    expect(boxes.find((box) => box.name === "Pocket")?.parent).toBe("Shelf")
    const items = snapshot.items as { name: string; box: string | null; wishlist_target: string | null }[]
    expect(items.find((item) => item.name === "Drawer coin")?.box).toBe("Shelf")
    expect(items.find((item) => item.name === "Drawer wish")?.wishlist_target).toBe("Shelf")
  })

  it("move-up: a top-level box empties to the root and its wishlist detaches with the saved audience", async () => {
    const { snapshot } = await differential(nested, ["Cabinet"], "move-up")
    const items = snapshot.items as { name: string; box: string | null; wishlist_detached_visibility: string | null }[]
    expect(items.find((item) => item.name === "Cabinet figure")?.box).toBeNull()
    const boxes = snapshot.boxes as { name: string; parent: string | null }[]
    expect(boxes.find((box) => box.name === "Tray")?.parent).toBeNull()
  })

  it("move-up: a box and its descendant together land contents on the nearest surviving ancestor", async () => {
    const { snapshot } = await differential(nested, ["Drawer", "Pocket"], "move-up")
    const boxes = snapshot.boxes as { name: string; parent: string | null }[]
    expect(boxes.find((box) => box.name === "Lining")?.parent).toBe("Shelf")
    const items = snapshot.items as { name: string; box: string | null; wishlist_target: string | null }[]
    expect(items.find((item) => item.name === "Pocket pin")?.box).toBe("Shelf")
    expect(items.find((item) => item.name === "Pocket wish")?.wishlist_target).toBe("Shelf")
  })

  it("move-up: a whole chain from the top deletes to the root", async () => {
    await differential(nested, ["Shelf", "Drawer", "Pocket", "Lining"], "move-up")
  })

  it("move-up: a wishlist retarget onto a wider container is accepted, not a privacy conflict", async () => {
    const { graph, snapshot } = await differential(nested, ["Pocket"], "move-up")
    expect(graph.ok).toBe(true)
    const items = snapshot.items as { name: string; wishlist_target: string | null }[]
    expect(items.find((item) => item.name === "Pocket wish")?.wishlist_target).toBe("Drawer")
  })

  it("move-up: default audiences under a private root", async () => {
    await differential({ spec: nested.spec }, ["Shelf", "Pocket"], "move-up")
  })
})

describe("sharing_delete_boxes on Neo4j: corrupt hierarchy", () => {
  it("refuses a selection on a CHILD_OF cycle, as the SQL CYCLE check does, and changes nothing", async () => {
    const world = await createParityWorld({ users: 1 })
    worlds.push(world)
    const seeded = await seedCollection(world, world.owner.id, { boxes: [{ name: "X", children: [{ name: "Y" }] }] })
    await world.syncGraph()
    // Postgres cannot hold a cycle (guard_box_tree); build one in the graph only.
    await writeRows(
      `MATCH (u:User {id: $userId})-[root:ROOT_BOX]->(x:Box {id: $x}), (y:Box {id: $y, user_id: $userId})
       DELETE root CREATE (x)-[:CHILD_OF]->(y)`,
      { userId: world.owner.id, x: seeded.boxIds.X, y: seeded.boxIds.Y }
    )
    const before = await snapshotGraph(world.owner.id)
    for (const mode of ["delete-all", "move-up"]) {
      const graph = await callGraphRpc("sharing_delete_boxes", {
        p_actor_id: world.owner.id,
        p_box_ids: [seeded.boxIds.X],
        p_mode: mode,
      })
      expect(graph.data).toEqual({ ok: false, error: { code: "invalid_input", status: 400 } })
    }
    expect(await snapshotGraph(world.owner.id)).toEqual(before)
  })
})

describe("sharing_delete_boxes on Neo4j: refusals match the SQL function", () => {
  async function both(build: (ids: { own: string; other: string }) => Record<string, unknown>) {
    const world = await createParityWorld({ users: 2 })
    worlds.push(world)
    const [owner, other] = world.users
    const own = await seedCollection(world, owner.id, { boxes: [{ name: "Mine", children: [{ name: "Inner" }] }] })
    const theirs = await seedCollection(world, other.id, { boxes: [{ name: "Theirs" }] })
    await world.syncGraph()
    const args = build({ own: own.boxIds.Mine, other: theirs.boxIds.Theirs })
    const actor = "p_actor_id" in args ? args.p_actor_id : owner.id
    const full = { p_actor_id: actor, ...args }
    const sql = await world.service.rpc("sharing_delete_boxes", full)
    const before = await snapshotGraph(owner.id)
    const graph = await callGraphRpc("sharing_delete_boxes", full)
    expect(graph.error).toBeNull()
    expect(sql.error).toBeNull()
    expect(graph.data).toEqual(sql.data)
    // A refusal changes nothing, for either user.
    expect(await snapshotGraph(owner.id)).toEqual(before)
    expect((await snapshotGraph(other.id)).boxes).toHaveLength(1)
    return graph.data
  }

  it("another user's box id is not found", async () => {
    expect(await both(({ other }) => ({ p_box_ids: [other], p_mode: "delete-all" }))).toEqual({
      ok: false,
      error: { code: "not_found", status: 404 },
    })
  })

  it("a mix of own and another user's ids is not found", async () => {
    expect((await both(({ own, other }) => ({ p_box_ids: [own, other], p_mode: "move-up" }))) as object).toMatchObject({
      error: { code: "not_found" },
    })
  })

  it("an unknown id is not found", async () => {
    await both(() => ({ p_box_ids: [randomUUID()], p_mode: "move-up" }))
  })

  it("an empty list is invalid", async () => {
    expect((await both(() => ({ p_box_ids: [], p_mode: "delete-all" }))) as object).toMatchObject({
      error: { code: "invalid_input" },
    })
  })

  it("more than 200 distinct ids is invalid", async () => {
    await both(({ own }) => ({
      p_box_ids: [own].concat(Array.from({ length: 200 }, () => randomUUID())),
      p_mode: "delete-all",
    }))
  })

  it("more than 200 copies of one id count once", async () => {
    const result = await both(({ other }) => ({
      p_box_ids: Array.from({ length: 250 }, () => other),
      p_mode: "delete-all",
    }))
    expect(result).toMatchObject({ error: { code: "not_found" } })
  })

  it("a bad mode is invalid", async () => {
    await both(({ own }) => ({ p_box_ids: [own], p_mode: "explode" }))
  })

  it("a null id in the list is invalid", async () => {
    await both(({ own }) => ({ p_box_ids: [own, null], p_mode: "move-up" }))
  })

  it("a malformed uuid fails the cast on both, before any other check", async () => {
    const world = await createParityWorld({ users: 1 })
    worlds.push(world)
    for (const args of [
      { p_actor_id: world.owner.id, p_box_ids: ["not-a-uuid", null], p_mode: "move-up" },
      { p_actor_id: "nope", p_box_ids: [randomUUID()], p_mode: "explode" },
    ]) {
      const sql = await world.service.rpc("sharing_delete_boxes", args)
      const graph = await callGraphRpc("sharing_delete_boxes", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })

  it("a null actor needs authentication", async () => {
    await both(({ own }) => ({ p_actor_id: null, p_box_ids: [own], p_mode: "move-up" }))
  })
})
