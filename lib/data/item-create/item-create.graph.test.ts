import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  comparableSnapshot,
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type CollectionSpec,
  type ParityUser,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { ItemCapExceededError } from "@/lib/api/item-cap-error"
import { createItems } from "@/lib/api/create-item"
import { getItemCount } from "@/lib/subscription"
import { listSupabaseImportMatches, listSupabaseSuggestionMatches } from "./supabase"
import {
  createGraphItems,
  deleteGraphCreatedBox,
  listGraphItemMatches,
  prepareGraphItemSpecs,
  pgDateText,
  pgMoney,
  pgTimestampText,
} from "./neo4j"
import type { CreateItemInput } from "./types"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

// `media_get_owned_asset` goes to Postgres through the service client: point it at the local stack.
const serviceHolder = vi.hoisted(() => ({ client: null as SupabaseClient | null }))
vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: () => serviceHolder.client,
}))

const worlds: ParityWorld[] = []
const savedBackend = process.env.DATA_BACKEND

afterEach(() => {
  if (savedBackend === undefined) delete process.env.DATA_BACKEND
  else process.env.DATA_BACKEND = savedBackend
})

afterAll(async () => {
  for (const world of worlds) {
    // world.cleanup() deletes media_assets before the users, which photos referencing an asset block.
    await world.pg.query(
      "DELETE FROM public.photos p USING public.items i WHERE i.id = p.item_id AND p.asset_id IS NOT NULL AND i.user_id = ANY($1::uuid[])",
      [world.users.map((user) => user.id)]
    )
    await world.cleanup()
  }
})

async function newWorld(users: number): Promise<ParityWorld> {
  const world = await createParityWorld({ users })
  worlds.push(world)
  serviceHolder.client = world.service
  return world
}

type Build = (seeded: SeededCollection, userId: string) => CreateItemInput[]

async function createAs(backend: "supabase" | "neo4j", user: ParityUser, items: CreateItemInput[]) {
  if (backend === "neo4j") process.env.DATA_BACKEND = "neo4j"
  else delete process.env.DATA_BACKEND
  try {
    return await createItems({ supabase: user.supabase as never, userId: user.id, items })
  } finally {
    delete process.env.DATA_BACKEND
  }
}

/** The error a create raised, reduced to what callers branch on. */
async function failure(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ItemCapExceededError) {
      return { cap: true, currentCount: error.currentCount, limit: error.cap }
    }
    const e = error as { code?: unknown; message?: unknown }
    return { code: e.code, message: e.message }
  }
  throw new Error("expected the create to fail")
}

async function pgRevision(world: ParityWorld, userId: string): Promise<bigint> {
  const result = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [userId])
  return BigInt(result.rows[0].r)
}

async function graphRevision(userId: string): Promise<bigint> {
  const rows = await readRows("MATCH (u:User {id: $userId}) RETURN toString(u.sharing_revision) AS r", { userId })
  return BigInt(rows[0].r as string)
}

/** Value points created "now" carry each store's own clock: compare them as `<now>`. */
function comparable(snapshot: Parameters<typeof comparableSnapshot>[0]): Record<string, unknown> {
  const out = comparableSnapshot(snapshot)
  const recent = Date.now() - 10 * 60_000
  out.valuePoints = (out.valuePoints as string[])
    .map((line) => {
      const parts = line.split(" | ")
      return Date.parse(parts[2]) > recent ? `${parts[0]} | ${parts[1]} | <now>` : line
    })
    .sort()
  return out
}

async function expectSameCollection(world: ParityWorld, pgUser: string, graphUser: string) {
  expect(comparable(await snapshotGraph(graphUser))).toEqual(comparable(await snapshotPostgres(world, pgUser)))
}

const FIXTURE: CollectionSpec = {
  tags: [{ name: "Red" }, { name: "Blue", color: "green" }],
  boxes: [{ name: "Shelf", children: [{ name: "Inner" }] }],
}

describe("createItems parity (supabase vs neo4j)", () => {
  let world: ParityWorld
  let pgUser: ParityUser
  let graphUser: ParityUser
  let stranger: ParityUser
  const seeded: Record<string, SeededCollection> = {}

  beforeAll(async () => {
    world = await newWorld(3)
    ;[pgUser, graphUser, stranger] = world.users
    for (const user of world.users) seeded[user.id] = await seedCollection(world, user.id, FIXTURE)
    await world.syncGraph()
  })

  async function applyBoth(build: Build) {
    const pgBefore = await pgRevision(world, pgUser.id)
    const graphBefore = await graphRevision(graphUser.id)
    const fromPg = await createAs("supabase", pgUser, build(seeded[pgUser.id], pgUser.id))
    const fromGraph = await createAs("neo4j", graphUser, build(seeded[graphUser.id], graphUser.id))
    expect(fromGraph.operations).toEqual(fromPg.operations)
    expect(fromGraph.itemIds).toHaveLength(fromPg.itemIds.length)
    expect(await pgRevision(world, pgUser.id)).toBeGreaterThan(pgBefore)
    expect(await graphRevision(graphUser.id)).toBe(graphBefore + BigInt(1))
    await expectSameCollection(world, pgUser.id, graphUser.id)
    return { fromPg, fromGraph }
  }

  it("creates a root item with photos, tags and its first value point", async () => {
    await applyBoth((s, userId) => [
      {
        itemData: {
          name: "Root coin",
          description: "Silver",
          current_value: 12.345,
          acquisition_date: "2026-01-02",
          acquisition_price: 10,
          expected_price: null,
          thumbnail_url: "https://example.invalid/a.jpg",
          box_id: null,
          wishlist_target_box_id: null,
          user_id: userId,
          is_wishlist: false,
        },
        photos: [
          { url: "https://example.invalid/a.jpg", storage_path: `${userId}/items/a.jpg`, is_thumbnail: true },
          { url: "https://example.invalid/b.jpg", is_thumbnail: false },
        ],
        // Own tag twice, a stranger's tag and an unknown id: only the own tag is linked, once.
        tagIds: [s.tagIds.Red, s.tagIds.Red, seeded[stranger.id].tagIds.Blue, randomUUID()],
        currentValue: 12.345,
      },
    ])
  })

  it("creates a batch: box item, wishlist with and without target, copied history, positions", async () => {
    const { fromGraph } = await applyBoth((s, userId) => [
      {
        itemData: {
          name: "Boxed lens",
          current_value: 250,
          acquisition_date: "2025-12-31T23:30:00+00:00",
          box_id: s.boxIds.Shelf,
          wishlist_target_box_id: null,
          user_id: userId,
          is_wishlist: false,
          position: 3,
        },
        tagIds: [s.tagIds.Red, s.tagIds.Blue],
        valueHistory: [
          { value: 200, recorded_at: "2025-06-01T10:00:00.123456+00:00" },
          { value: 250.005, recorded_at: "2025-07-01T10:00:00Z" },
        ],
        currentValue: 250,
      },
      {
        itemData: {
          name: "Wish for inner",
          expected_price: 99.99,
          box_id: null,
          wishlist_target_box_id: s.boxIds.Inner,
          user_id: userId,
          is_wishlist: true,
        },
        photos: [{ url: "https://example.invalid/w.jpg", is_thumbnail: true }],
        tagIds: [],
      },
      {
        itemData: {
          name: "Loose wish",
          box_id: null,
          wishlist_target_box_id: null,
          user_id: userId,
          is_wishlist: true,
        },
        // An empty copied history: no value point even with a current value.
        valueHistory: [],
        currentValue: 5,
      },
      {
        itemData: { name: "Inner item", box_id: s.boxIds.Inner, user_id: userId, is_wishlist: false },
        tagIds: [s.tagIds.Blue.toUpperCase()],
      },
    ])
    // Input order is kept.
    const names = await readRows(
      "UNWIND $ids AS id MATCH (i:Item {id: id}) WHERE i.user_id = $userId RETURN i.name AS name",
      { ids: fromGraph.itemIds, userId: graphUser.id }
    )
    expect(names.map((row) => row.name)).toEqual(["Boxed lens", "Wish for inner", "Loose wish", "Inner item"])
    // The graph relationships the model expects.
    const shape = await readRows(
      `MATCH (owner:User {id: $userId})-[:OWNS]->(i:Item) WHERE i.name IN ['Boxed lens', 'Wish for inner', 'Loose wish', 'Root coin']
       RETURN i.name AS name, EXISTS { (owner)-[:ROOT_ITEM]->(i) } AS root,
         EXISTS { (i)-[:IN_BOX]->(:Box) } AS inBox, EXISTS { (i)-[:WISHLIST_FOR]->(:Box) } AS wish ORDER BY name`,
      { userId: graphUser.id }
    )
    expect(shape).toEqual([
      { name: "Boxed lens", root: false, inBox: true, wish: false },
      { name: "Loose wish", root: false, inBox: false, wish: false },
      { name: "Root coin", root: true, inBox: false, wish: false },
      { name: "Wish for inner", root: false, inBox: false, wish: true },
    ])
  })

  it("creates photos that reference a ready asset of the user", async () => {
    const assetFor = async (userId: string, name: string) => {
      const path = `${userId}/items/${name}.jpg`
      const result = await world.pg.query(
        "INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state) VALUES ($1, 'item-photos', $2, 'image/jpeg', 10, 'ready') RETURNING id",
        [userId, path]
      )
      return { id: result.rows[0].id as string, path }
    }
    const pgAsset = await assetFor(pgUser.id, "asset-ok")
    const graphAsset = await assetFor(graphUser.id, "asset-ok")
    await applyBoth((_s, userId) => {
      const asset = userId === pgUser.id ? pgAsset : graphAsset
      return [
        {
          itemData: { name: "Asset photo item", user_id: userId, is_wishlist: false, acquisition_date: "2026-02-03" },
          photos: [
            {
              url: "https://example.invalid/asset.jpg",
              storage_path: asset.path,
              asset_id: asset.id,
              is_thumbnail: true,
            },
          ],
        },
      ]
    })
  })

  it("reads the preview matches the same way", async () => {
    const graphRows = await listGraphItemMatches(graphUser.id)
    const pgRows = await listSupabaseSuggestionMatches(pgUser.supabase as never, pgUser.id)
    const boxNames = (s: SeededCollection) => {
      const names: Record<string, string> = {}
      for (const name of Object.keys(s.boxIds)) names[s.boxIds[name]] = name
      return names
    }
    const named = (rows: typeof pgRows, s: SeededCollection) =>
      rows
        .map((row) => ({
          name: row.name,
          is_wishlist: row.is_wishlist,
          box: row.box_id ? boxNames(s)[row.box_id] : null,
          target: row.wishlist_target_box_id ? boxNames(s)[row.wishlist_target_box_id] : null,
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    expect(named(graphRows, seeded[graphUser.id])).toEqual(named(pgRows, seeded[pgUser.id]))
    const importRows = await listSupabaseImportMatches(pgUser.supabase as never, pgUser.id)
    expect(importRows.map((row) => row.name).sort()).toEqual(graphRows.map((row) => row.name).sort())
  })

  it("counts collection items like Postgres", async () => {
    const pgCount = await getItemCount(pgUser.supabase as never, pgUser.id)
    process.env.DATA_BACKEND = "neo4j"
    expect(await getItemCount(graphUser.supabase as never, graphUser.id)).toBe(pgCount)
  })
})

describe("createItems rejections (supabase vs neo4j)", () => {
  let world: ParityWorld
  let pgUser: ParityUser
  let graphUser: ParityUser
  let stranger: ParityUser
  const seeded: Record<string, SeededCollection> = {}

  beforeAll(async () => {
    world = await newWorld(3)
    ;[pgUser, graphUser, stranger] = world.users
    for (const user of world.users) seeded[user.id] = await seedCollection(world, user.id, FIXTURE)
    await world.syncGraph()
  })

  async function rejectBoth(build: Build, options: { pgLeavesItems?: boolean } = {}) {
    const pgBefore = await pgRevision(world, pgUser.id)
    const graphBefore = await graphRevision(graphUser.id)
    const graphSnapshotBefore = comparable(await snapshotGraph(graphUser.id))
    const fromPg = await failure(createAs("supabase", pgUser, build(seeded[pgUser.id], pgUser.id)))
    const fromGraph = await failure(createAs("neo4j", graphUser, build(seeded[graphUser.id], graphUser.id)))
    expect(fromGraph).toEqual(fromPg)
    // neo4j writes the batch in one statement: nothing lands and the revision stays.
    expect(await graphRevision(graphUser.id)).toBe(graphBefore)
    expect(comparable(await snapshotGraph(graphUser.id))).toEqual(graphSnapshotBefore)
    if (!options.pgLeavesItems) expect(await pgRevision(world, pgUser.id)).toBe(pgBefore)
    return fromGraph
  }

  const item = (userId: string, extra: Record<string, unknown>): CreateItemInput => ({
    itemData: { name: `Rejected ${randomUUID().slice(0, 8)}`, user_id: userId, is_wishlist: false, ...extra },
  })

  it("rejects another user's box as collection target", async () => {
    const error = await rejectBoth((_s, userId) => [item(userId, { box_id: seeded[stranger.id].boxIds.Shelf })])
    expect(error).toEqual({ code: "23514", message: "invalid collection target" })
  })

  it("rejects an unknown box and another user's wishlist target", async () => {
    await rejectBoth((_s, userId) => [item(userId, { box_id: randomUUID() })])
    const error = await rejectBoth((_s, userId) => [
      item(userId, { is_wishlist: true, wishlist_target_box_id: seeded[stranger.id].boxIds.Inner }),
    ])
    expect(error).toEqual({ code: "23514", message: "invalid wishlist target" })
  })

  it("rejects a whole batch when one row is bad", async () => {
    await rejectBoth((s, userId) => [
      item(userId, { box_id: s.boxIds.Shelf }),
      item(userId, { box_id: seeded[stranger.id].boxIds.Shelf }),
    ])
  })

  it("rejects a wishlist target on a collection item", async () => {
    const error = await rejectBoth((s, userId) => [item(userId, { wishlist_target_box_id: s.boxIds.Shelf })])
    expect(error.code).toBe("23514")
  })

  it("rejects malformed box and tag ids", async () => {
    const box = await rejectBoth((_s, userId) => [item(userId, { box_id: "not-a-uuid" })])
    expect(box.code).toBe("22P02")
    const tag = await rejectBoth((_s, userId) => [{ ...item(userId, {}), tagIds: ["nope"] }])
    expect(tag.code).toBe("22P02")
  })

  it("rejects a batch whose value rows leave a listed recorded_at out", async () => {
    // supabase-js lists recorded_at for the whole batch, so the fresh first value point gets NULL.
    const error = await rejectBoth(
      (_s, userId) => [
        { ...item(userId, {}), valueHistory: [{ value: 1, recorded_at: "2025-01-01T00:00:00Z" }] },
        { ...item(userId, { current_value: 2 }), currentValue: 2 },
      ],
      { pgLeavesItems: true }
    )
    expect(error.code).toBe("23502")
  })

  it("rejects a value that overflows numeric(10,2)", async () => {
    const error = await rejectBoth((_s, userId) => [item(userId, { current_value: 123456789 })])
    expect(error.code).toBe("22003")
  })

  it("rejects a photo asset that is not the user's ready item photo", async () => {
    const strangerPath = `${stranger.id}/items/foreign.jpg`
    const foreign = await world.pg.query(
      "INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state) VALUES ($1, 'item-photos', $2, 'image/jpeg', 10, 'ready') RETURNING id",
      [stranger.id, strangerPath]
    )
    // Postgres inserts the item before its photos, so the item row stays behind there.
    const error = await rejectBoth(
      (_s, userId) => [
        {
          ...item(userId, {}),
          photos: [
            {
              url: "https://example.invalid/x.jpg",
              storage_path: strangerPath,
              asset_id: foreign.rows[0].id,
              is_thumbnail: true,
            },
          ],
        },
      ],
      { pgLeavesItems: true }
    )
    expect(error).toEqual({ code: "23514", message: "invalid media reference" })

    const pending = async (userId: string) => {
      const path = `${userId}/items/pending.jpg`
      const result = await world.pg.query(
        "INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state) VALUES ($1, 'item-photos', $2, 'image/jpeg', 10, 'pending') RETURNING id",
        [userId, path]
      )
      return { id: result.rows[0].id as string, path }
    }
    const pgPending = await pending(pgUser.id)
    const graphPending = await pending(graphUser.id)
    await rejectBoth(
      (_s, userId) => {
        const asset = userId === pgUser.id ? pgPending : graphPending
        return [
          {
            ...item(userId, {}),
            photos: [
              {
                url: "https://example.invalid/p.jpg",
                storage_path: asset.path,
                asset_id: asset.id,
                is_thumbnail: true,
              },
            ],
          },
        ]
      },
      { pgLeavesItems: true }
    )
  })
})

describe("free-tier cap (supabase vs neo4j)", () => {
  let world: ParityWorld
  let pgUser: ParityUser
  let graphUser: ParityUser
  let raceUser: ParityUser

  beforeAll(async () => {
    world = await newWorld(3)
    ;[pgUser, graphUser, raceUser] = world.users
    for (const user of world.users) {
      // As the superuser the cap trigger stands aside: fill 99 of the 100 slots, plus wishlist items that do not count.
      await world.pg.query(
        `INSERT INTO public.items (user_id, name, is_wishlist)
         SELECT $1::uuid, 'Filler ' || g, false FROM generate_series(1, 99) g
         UNION ALL SELECT $1::uuid, 'Wish filler ' || g, true FROM generate_series(1, 3) g`,
        [user.id]
      )
    }
    await world.syncGraph()
  })

  const collection = (userId: string, name: string): CreateItemInput => ({
    itemData: { name, user_id: userId, is_wishlist: false, acquisition_date: "2026-03-04" },
  })

  it("rejects a batch that would pass the cap, before writing anything", async () => {
    const graphBefore = await graphRevision(graphUser.id)
    const fromPg = await failure(
      createAs("supabase", pgUser, [collection(pgUser.id, "Over A"), collection(pgUser.id, "Over B")])
    )
    const fromGraph = await failure(
      createAs("neo4j", graphUser, [collection(graphUser.id, "Over A"), collection(graphUser.id, "Over B")])
    )
    expect(fromGraph).toEqual(fromPg)
    expect(fromGraph).toEqual({ cap: true, currentCount: 99, limit: 100 })
    expect(await graphRevision(graphUser.id)).toBe(graphBefore)
  })

  it("creates the item that exactly reaches the cap, then rejects the next one", async () => {
    await createAs("supabase", pgUser, [collection(pgUser.id, "Last slot")])
    await createAs("neo4j", graphUser, [collection(graphUser.id, "Last slot")])
    await expectSameCollection(world, pgUser.id, graphUser.id)

    const fromPg = await failure(createAs("supabase", pgUser, [collection(pgUser.id, "One too many")]))
    const fromGraph = await failure(createAs("neo4j", graphUser, [collection(graphUser.id, "One too many")]))
    expect(fromGraph).toEqual(fromPg)
    expect(fromGraph).toEqual({ cap: true, currentCount: 100, limit: 100 })
  })

  it("raises the trigger's own error text at the cap", async () => {
    const { error } = await pgUser.supabase
      .from("items")
      .insert({ name: "Direct insert", user_id: pgUser.id, is_wishlist: false })
    const specs = prepareGraphItemSpecs(graphUser.id, [collection(graphUser.id, "Direct insert")])
    const graphError = await createGraphItems(graphUser.id, specs, 100).then(
      () => null,
      (e: { code: string; message: string }) => ({ code: e.code, message: e.message })
    )
    expect(graphError).toEqual({ code: error?.code, message: error?.message })
    expect(graphError?.message).toBe("item_limit_reached:100:100")
  })

  it("still creates wishlist items at the cap", async () => {
    const wish = (userId: string): CreateItemInput => ({
      itemData: { name: "Wish at cap", user_id: userId, is_wishlist: true },
    })
    await createAs("supabase", pgUser, [wish(pgUser.id)])
    await createAs("neo4j", graphUser, [wish(graphUser.id)])
    await expectSameCollection(world, pgUser.id, graphUser.id)
  })

  it("lets only one of two concurrent creates take the last slot", async () => {
    process.env.DATA_BACKEND = "neo4j"
    const attempt = (name: string) =>
      createItems({ supabase: raceUser.supabase as never, userId: raceUser.id, items: [collection(raceUser.id, name)] })
    const results = await Promise.allSettled([attempt("Race A"), attempt("Race B")])
    const fulfilled = results.filter((result) => result.status === "fulfilled")
    const rejected = results.filter((result) => result.status === "rejected") as PromiseRejectedResult[]
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toBeInstanceOf(ItemCapExceededError)
    expect((rejected[0].reason as ItemCapExceededError).currentCount).toBe(100)
    expect(await getItemCount(raceUser.supabase as never, raceUser.id)).toBe(100)
  })
})

describe("staged suggestion rollback in neo4j mode", () => {
  it("deletes only the user's own empty box", async () => {
    const world = await newWorld(2)
    const [owner, other] = world.users
    const seeded = await seedCollection(world, owner.id, {
      boxes: [{ name: "Empty new" }, { name: "Used", items: [{ name: "Keeps it" }] }],
    })
    await world.syncGraph()
    const before = await graphRevision(owner.id)

    expect(await deleteGraphCreatedBox(other.id, seeded.boxIds["Empty new"])).toBe(false)
    expect(await deleteGraphCreatedBox(owner.id, seeded.boxIds.Used)).toBe(false)
    expect(await deleteGraphCreatedBox(owner.id, "not-a-uuid")).toBe(false)
    expect(await graphRevision(owner.id)).toBe(before)

    expect(await deleteGraphCreatedBox(owner.id, seeded.boxIds["Empty new"].toUpperCase())).toBe(true)
    expect(await graphRevision(owner.id)).toBe(before + BigInt(1))
    const left = await readRows("MATCH (:User {id: $id})-[:OWNS]->(b:Box) RETURN b.name AS name", { id: owner.id })
    expect(left.map((row) => row.name)).toEqual(["Used"])
  })
})

describe("date and timestamp literals", () => {
  it("reads the date forms Postgres accepts", () => {
    expect(pgDateText("2026-01-02")).toBe("2026-01-02")
    expect(pgDateText("2025-12-31T23:30:00+00:00")).toBe("2025-12-31")
    expect(pgDateText("2026/01/02")).toBe("2026-01-02")
    expect(pgDateText("Jan 2 2026")).toBe("2026-01-02")
    expect(() => pgDateText("2026-02-30")).toThrow("invalid input syntax for type date")
    expect(() => pgDateText("soon")).toThrow("invalid input syntax for type date")
  })

  it("turns timestamp literals into ISO text Cypher parses", () => {
    expect(pgTimestampText("2025-06-01")).toBe("2025-06-01T00:00:00Z")
    expect(pgTimestampText("2025-06-01 10:00:00.123456+00")).toBe("2025-06-01T10:00:00.123456+00:00")
    expect(pgTimestampText("2025-06-01T10:00:00+0530")).toBe("2025-06-01T10:00:00+05:30")
    expect(pgTimestampText("2025-06-01T10:00:00z")).toBe("2025-06-01T10:00:00Z")
    expect(pgTimestampText("2025-06-01T10:00")).toBe("2025-06-01T10:00Z")
    expect(pgTimestampText("Jun 1 2025 10:00:00 GMT")).toBe("2025-06-01T10:00:00.000Z")
    expect(() => pgTimestampText("2025-06-31")).toThrow("invalid input syntax for type timestamp")
  })

  it("stores the same instants as Postgres", async () => {
    const world = await newWorld(2)
    const [pgUser, graphUser] = world.users
    const build = (userId: string): CreateItemInput[] => [
      {
        itemData: { name: "Dated", user_id: userId, is_wishlist: false, acquisition_date: "2026/01/02" },
        valueHistory: [
          { value: 1, recorded_at: "2025-06-01" },
          { value: 2, recorded_at: "2025-06-02 10:00:00.123456+02" },
          { value: 3, recorded_at: "2025-06-03T10:00:00" },
        ],
      },
    ]
    await createAs("supabase", pgUser, build(pgUser.id))
    await createAs("neo4j", graphUser, build(graphUser.id))
    await expectSameCollection(world, pgUser.id, graphUser.id)
  })
})

describe("pgMoney", () => {
  it("rounds like numeric(10,2)", () => {
    expect(pgMoney(1.005)).toBe(1.01)
    expect(pgMoney(-1.005)).toBe(-1.01)
    expect(pgMoney(12.344)).toBe(12.34)
    expect(pgMoney(0)).toBe(0)
    expect(pgMoney(null)).toBeNull()
    expect(() => pgMoney(99999999.995)).toThrow("numeric field overflow")
  })
})
