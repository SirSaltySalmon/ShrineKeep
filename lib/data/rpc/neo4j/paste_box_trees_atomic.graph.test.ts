import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import {
  comparableSnapshot,
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type CollectionSnapshot,
  type CollectionSpec,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { callGraphRpc } from "@/lib/data/rpc"

// The handler reads the cap with item_cap_for_user through the service client: point it at the local stack.
vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

type Audience = "private" | "friends" | "public"

interface Fixture {
  spec: CollectionSpec
  root?: { collection: Audience; wishlist: Audience; share: boolean }
  /** Box audiences, parents before children. */
  boxes?: [box: string, collection: Audience, wishlist: Audience, share: boolean][]
  /** Collection items added at the root before the paste. */
  filler?: number
  pro?: boolean
  /** Public access disabled: the owner may not publish. */
  publicAccessDisabled?: boolean
}

type Args = Record<string, unknown>
/** Payload for one user: its own seeded ids and the other user's. */
type BuildArgs = (own: SeededCollection, other: SeededCollection) => Args

const worlds: ParityWorld[] = []

afterAll(async () => {
  for (const world of worlds) await world.cleanup()
})

async function applyFixture(world: ParityWorld, userId: string, fixture: Fixture): Promise<SeededCollection> {
  if (fixture.root) {
    await world.pg.query(
      `UPDATE public.user_settings SET root_collection_visibility = $2, root_wishlist_visibility = $3, root_share_financials = $4
       WHERE user_id = $1`,
      [userId, fixture.root.collection, fixture.root.wishlist, fixture.root.share]
    )
  }
  const seeded = await seedCollection(world, userId, fixture.spec)
  for (const [box, collection, wishlist, share] of fixture.boxes ?? []) {
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = $2, wishlist_visibility = $3, share_financials = $4 WHERE id = $1",
      [seeded.boxIds[box], collection, wishlist, share]
    )
  }
  if (fixture.filler) {
    await world.pg.query(
      `INSERT INTO public.items (user_id, name, is_wishlist, position)
       SELECT $1, 'Filler ' || n, false, n FROM generate_series(1, $2) AS n`,
      [userId, fixture.filler]
    )
  }
  if (fixture.pro) {
    await world.pg.query(
      "INSERT INTO public.subscriptions (user_id, stripe_customer_id, status) VALUES ($1, $2, 'active')",
      [userId, `cus_${randomUUID()}`]
    )
  }
  if (fixture.publicAccessDisabled) {
    await world.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [userId])
  }
  return seeded
}

async function graphRevision(userId: string): Promise<bigint> {
  const [row] = await readRows("MATCH (u:User {id: $id}) RETURN toString(u.sharing_revision) AS revision", {
    id: userId,
  })
  return BigInt(row.revision as string)
}

/** Value points written with "now" differ between the two runs; everything else must match exactly. */
function comparable(snapshot: CollectionSnapshot): Record<string, unknown> {
  const result = comparableSnapshot(snapshot)
  const recent = Date.now() - 10 * 60 * 1000
  result.valuePoints = (result.valuePoints as string[])
    .map((line) => {
      const parts = line.split(" | ")
      return Date.parse(parts[2]) > recent ? `${parts[0]} | ${parts[1]} | <now>` : line
    })
    .sort()
  const itemName: Record<string, string> = {}
  for (const item of snapshot.items) itemName[item.id as string] = item.name as string
  result.photoDetails = snapshot.photos
    .map((photo) =>
      [itemName[photo.item_id as string], photo.url, photo.storage_path, photo.asset_id, photo.is_thumbnail].join(" | ")
    )
    .sort()
  return result
}

function boxNames(snapshot: CollectionSnapshot, ids: string[]): string[] {
  return ids.map((id) => (snapshot.boxes.find((box) => box.id === id)?.name as string) ?? `unknown:${id}`)
}

/**
 * Seed the same fixture for two fresh users, call the SQL function as one of
 * them (the owner's own client, as the app calls it) and the graph handler for
 * the synced copy of the other, and compare results, errors and collections.
 */
async function differential(fixture: Fixture, build: BuildArgs) {
  const world = await createParityWorld({ users: 2 })
  worlds.push(world)
  const [sqlUser, graphUser] = world.users
  const sqlSeed = await applyFixture(world, sqlUser.id, fixture)
  const graphSeed = await applyFixture(world, graphUser.id, fixture)
  await world.syncGraph()

  const before = await graphRevision(graphUser.id)
  const sql = await sqlUser.supabase.rpc("paste_box_trees_atomic", {
    ...build(sqlSeed, graphSeed),
    p_user_id: sqlUser.id,
  })
  const graph = await callGraphRpc("paste_box_trees_atomic", { ...build(graphSeed, sqlSeed), p_user_id: graphUser.id })

  const sqlSnapshot = await snapshotPostgres(world, sqlUser.id)
  const graphSnapshot = await snapshotGraph(graphUser.id)
  if (sql.error) {
    expect(graph.data).toBeNull()
    expect({ message: graph.error?.message, code: graph.error?.code }).toEqual({
      message: sql.error.message,
      code: sql.error.code,
    })
    expect(await graphRevision(graphUser.id)).toBe(before)
  } else {
    expect(graph.error).toBeNull()
    expect(graph.data.created_items).toBe(sql.data.created_items)
    expect(boxNames(graphSnapshot, graph.data.created_box_ids)).toEqual(boxNames(sqlSnapshot, sql.data.created_box_ids))
    expect(await graphRevision(graphUser.id)).toBeGreaterThan(before)
  }
  expect(comparable(graphSnapshot)).toEqual(comparable(sqlSnapshot))
  return { sql, graph, snapshot: comparable(graphSnapshot) }
}

const TEMP = {
  a: "a0000000-0000-4000-8000-000000000001",
  b: "a0000000-0000-4000-8000-000000000002",
  c: "a0000000-0000-4000-8000-000000000003",
  d: "a0000000-0000-4000-8000-000000000004",
  e: "a0000000-0000-4000-8000-000000000005",
}

const base: Fixture = {
  spec: {
    tags: [
      { name: "Rare", color: "red" },
      { name: "Mint", color: "green" },
    ],
    boxes: [{ name: "Target", children: [{ name: "Inner target" }] }, { name: "Other shelf" }],
  },
}

function node(temp: string, parent: string | null, name: string, position: number, description: string | null = null) {
  return { temp_id: temp, parent_temp_id: parent, name, description, position }
}

function collectionItem(box: string, name: string, position: number, extra: Args = {}): Args {
  return {
    box_temp_id: box,
    position,
    name,
    description: null,
    current_value: null,
    acquisition_date: null,
    acquisition_price: null,
    thumbnail_url: null,
    photos: [],
    tag_ids: [],
    value_history: [],
    ...extra,
  }
}

function wishlistItem(box: string, name: string, position: number, extra: Args = {}): Args {
  return {
    box_temp_id: box,
    position,
    name,
    description: null,
    current_value: null,
    expected_price: null,
    thumbnail_url: null,
    photos: [],
    tag_ids: [],
    value_history: [],
    ...extra,
  }
}

/** Two roots (given out of position order), nested children, every kind of item payload. */
function richPaste(target: (own: SeededCollection) => string | null): BuildArgs {
  return (own, other) => ({
    p_target_parent_box_id: target(own),
    p_cap: 100,
    p_nodes: [
      node(TEMP.b, null, "Pasted second root", 1),
      node(TEMP.a, null, "Pasted root", 0, "copied"),
      node(TEMP.c, TEMP.a, "Pasted child", 0),
      node(TEMP.d, TEMP.c, "Pasted grandchild", 0, ""),
      node(TEMP.e, TEMP.a, "Pasted child two", 1),
    ],
    p_items: [
      collectionItem(TEMP.a, "Pasted card", 1, {
        description: "mint card",
        current_value: 12.5,
        acquisition_date: "2025-12-24",
        acquisition_price: "10.25",
        thumbnail_url: "https://example.invalid/card.jpg",
        photos: [
          {
            url: "https://example.invalid/card.jpg",
            storage_path: "x/items/card.jpg",
            asset_id: randomUUID(),
            is_thumbnail: true,
          },
          { url: "https://example.invalid/card-2.jpg", is_thumbnail: false },
        ],
        // Own tags (one twice), another user's tag (skipped) and a null.
        tag_ids: [own.tagIds["Rare"], own.tagIds["Mint"], own.tagIds["Rare"].toUpperCase(), other.tagIds["Rare"], null],
        value_history: [
          { value: 10, recorded_at: "2026-01-01T00:00:00+00:00" },
          { value: 12.5, recorded_at: "2026-02-01T10:30:00.123456Z" },
        ],
      }),
      // No value_history key: one point from current_value.
      (() => {
        const item = collectionItem(TEMP.c, "Child card", 0, { current_value: 4 })
        delete item.value_history
        return item
      })(),
      // value_history JSON null: no point at all.
      collectionItem(TEMP.d, "Grandchild card", 0, { current_value: 3, value_history: null }),
      collectionItem(TEMP.d, "Grandchild card two", 2, { current_value: 2, tag_ids: [own.tagIds["Mint"]] }),
      collectionItem(TEMP.b, "Second root card", 0, { photos: null, tag_ids: null }),
    ],
    p_wishlist_items: [
      wishlistItem(TEMP.a, "Pasted wish", 0, {
        expected_price: 40,
        current_value: 35,
        photos: [{ url: "https://example.invalid/wish.jpg", storage_path: "x/items/wish.jpg", is_thumbnail: true }],
        tag_ids: [own.tagIds["Rare"]],
        value_history: [{ value: 30, recorded_at: "2026-03-03T03:03:03Z" }],
      }),
      (() => {
        const item = wishlistItem(TEMP.e, "Child wish", 0, { current_value: 8 })
        delete item.value_history
        return item
      })(),
    ],
  })
}

describe("paste_box_trees_atomic: graph handler vs SQL function", () => {
  it("pastes nested trees with items, photos, tags, history and wishlist items under a box with its own audiences", async () => {
    const { graph, snapshot } = await differential(
      {
        ...base,
        root: { collection: "public", wishlist: "public", share: true },
        boxes: [
          ["Target", "friends", "public", true],
          ["Inner target", "private", "friends", false],
        ],
      },
      richPaste((own) => own.boxIds["Target"])
    )
    expect(graph.data.created_items).toBe(7)
    expect(graph.data.created_box_ids).toHaveLength(2)
    const boxes = snapshot.boxes as Record<string, unknown>[]
    const pasted = boxes.filter((box) => String(box.name).startsWith("Pasted"))
    expect(pasted).toHaveLength(5)
    for (const box of pasted) {
      expect(box).toMatchObject({
        collection_visibility: "friends",
        wishlist_visibility: "public",
        share_financials: true,
      })
    }
  })

  it("pastes at the top level with the user's root audiences", async () => {
    await differential(
      { ...base, root: { collection: "friends", wishlist: "public", share: true } },
      richPaste(() => null)
    )
  })

  it("pastes into a nested private box", async () => {
    await differential(
      {
        ...base,
        root: { collection: "public", wishlist: "public", share: true },
        boxes: [
          ["Target", "public", "public", true],
          ["Inner target", "private", "friends", false],
        ],
      },
      richPaste((own) => own.boxIds["Inner target"])
    )
  })

  it("accepts a paste that exactly reaches a free user's cap (wishlist items do not count)", async () => {
    const { graph } = await differential({ ...base, filler: 98 }, (own) => ({
      p_target_parent_box_id: own.boxIds["Target"],
      p_cap: 1,
      p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
      p_items: [collectionItem(TEMP.a, "Cap one", 0), collectionItem(TEMP.a, "Cap two", 1)],
      p_wishlist_items: [wishlistItem(TEMP.a, "Cap wish", 0), wishlistItem(TEMP.a, "Cap wish two", 1)],
    }))
    expect(graph.data.created_items).toBe(4)
  })

  it("rejects a paste that exceeds a free user's cap, writing nothing", async () => {
    const { sql } = await differential({ ...base, filler: 98 }, (own) => ({
      p_target_parent_box_id: own.boxIds["Target"],
      p_cap: 1000,
      p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
      p_items: [
        collectionItem(TEMP.a, "Cap one", 0),
        collectionItem(TEMP.a, "Cap two", 1),
        collectionItem(TEMP.a, "Cap three", 2),
      ],
      p_wishlist_items: [],
    }))
    expect(sql.error).toMatchObject({ message: "item_limit_reached:98:100", code: "P0001" })
  })

  it("does not cap a Pro user", async () => {
    await differential({ ...base, filler: 99, pro: true }, (own) => ({
      p_target_parent_box_id: own.boxIds["Target"],
      p_cap: 100,
      p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
      p_items: [collectionItem(TEMP.a, "Pro one", 0), collectionItem(TEMP.a, "Pro two", 1)],
      p_wishlist_items: [],
    }))
  })

  it("rejects another user's target parent, an unknown one and a malformed one", async () => {
    const tree = { p_cap: 100, p_nodes: [node(TEMP.a, null, "Pasted root", 0)], p_items: [], p_wishlist_items: [] }
    const theirs = await differential(base, (_own, other) => ({
      ...tree,
      p_target_parent_box_id: other.boxIds["Target"],
    }))
    expect(theirs.sql.error).toMatchObject({ message: "invalid parent", code: "23514" })
    const unknown = await differential(base, () => ({ ...tree, p_target_parent_box_id: randomUUID() }))
    expect(unknown.sql.error).toMatchObject({ message: "invalid parent" })
    const malformed = await differential(base, () => ({ ...tree, p_target_parent_box_id: "not-a-box" }))
    expect(malformed.sql.error).toMatchObject({ code: "22P02" })
  })

  it("rejects publishing boxes for an owner who may not publish", async () => {
    const { sql } = await differential(
      { ...base, root: { collection: "public", wishlist: "private", share: false }, publicAccessDisabled: true },
      () => ({
        p_target_parent_box_id: null,
        p_cap: 100,
        p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
        p_items: [],
        p_wishlist_items: [],
      })
    )
    expect(sql.error).toMatchObject({ message: "publication unavailable", code: "42501" })
  })

  const tree = [node(TEMP.a, null, "Pasted root", 0), node(TEMP.b, TEMP.a, "Pasted child", 0)]
  const badPayloads: [label: string, build: BuildArgs][] = [
    ["no nodes", () => ({ p_nodes: [], p_items: [], p_wishlist_items: [] })],
    ["null nodes", () => ({ p_nodes: null, p_items: null, p_wishlist_items: null })],
    ["nodes that are not an array", () => ({ p_nodes: { temp_id: TEMP.a }, p_items: [], p_wishlist_items: [] })],
    ["a blank box name", () => ({ p_nodes: [node(TEMP.a, null, "   ", 0)], p_items: [], p_wishlist_items: [] })],
    [
      "an unknown parent temp id",
      () => ({ p_nodes: [node(TEMP.a, TEMP.c, "Pasted root", 0)], p_items: [], p_wishlist_items: [] }),
    ],
    [
      "a malformed temp id",
      () => ({ p_nodes: [node("temp-1", null, "Pasted root", 0)], p_items: [], p_wishlist_items: [] }),
    ],
    ["a missing temp id", () => ({ p_nodes: [{ name: "Pasted root" }], p_items: [], p_wishlist_items: [] })],
    [
      "a duplicate temp id",
      () => ({
        p_nodes: [node(TEMP.a, null, "Pasted root", 0), node(TEMP.a, null, "Again", 1)],
        p_items: [],
        p_wishlist_items: [],
      }),
    ],
    [
      "a fractional position",
      () => ({ p_nodes: [node(TEMP.a, null, "Pasted root", 1.5)], p_items: [], p_wishlist_items: [] }),
    ],
    [
      "a parent cycle",
      () => ({
        p_nodes: [
          node(TEMP.a, null, "Pasted root", 0),
          node(TEMP.b, TEMP.c, "Loop one", 0),
          node(TEMP.c, TEMP.b, "Loop two", 0),
        ],
        p_items: [],
        p_wishlist_items: [],
      }),
    ],
    ["a blank item name", () => ({ p_nodes: tree, p_items: [collectionItem(TEMP.b, " ", 0)], p_wishlist_items: [] })],
    [
      "a blank wishlist item name",
      () => ({ p_nodes: tree, p_items: [], p_wishlist_items: [wishlistItem(TEMP.b, "", 0)] }),
    ],
    [
      "an item in an unknown box",
      () => ({ p_nodes: tree, p_items: [collectionItem(TEMP.e, "Lost card", 0)], p_wishlist_items: [] }),
    ],
    ["an item without a box", () => ({ p_nodes: tree, p_items: [{ name: "Boxless card" }], p_wishlist_items: [] })],
    [
      "a malformed price",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Priced", 0, { acquisition_price: "cheap" })],
        p_wishlist_items: [],
      }),
    ],
    [
      "a malformed date",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Dated", 0, { acquisition_date: "the 32nd" })],
        p_wishlist_items: [],
      }),
    ],
    [
      "a date with trailing text",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Dated", 0, { acquisition_date: "2025-04-12 garbage" })],
        p_wishlist_items: [],
      }),
    ],
    [
      "an impossible date",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Dated", 0, { acquisition_date: "2025-02-30" })],
        p_wishlist_items: [],
      }),
    ],
    [
      "an impossible value point time",
      () => ({
        p_nodes: tree,
        p_items: [
          collectionItem(TEMP.b, "Valued", 0, { value_history: [{ value: 1, recorded_at: "2024-02-31T12:00:00Z" }] }),
        ],
        p_wishlist_items: [],
      }),
    ],
    [
      "a value point hour out of range",
      () => ({
        p_nodes: tree,
        p_items: [
          collectionItem(TEMP.b, "Valued", 0, { value_history: [{ value: 1, recorded_at: "2024-01-01T25:00:00Z" }] }),
        ],
        p_wishlist_items: [],
      }),
    ],
    [
      "a malformed tag id",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Tagged", 0, { tag_ids: ["rare"] })],
        p_wishlist_items: [],
      }),
    ],
    [
      "a photo without a url",
      () => ({
        p_nodes: tree,
        p_items: [],
        p_wishlist_items: [wishlistItem(TEMP.b, "Photo wish", 0, { photos: [{ is_thumbnail: true }] })],
      }),
    ],
    [
      "a value point without a value",
      () => ({
        p_nodes: tree,
        p_items: [collectionItem(TEMP.b, "Valued", 0, { value_history: [{ recorded_at: "2026-01-01T00:00:00Z" }] })],
        p_wishlist_items: [],
      }),
    ],
  ]
  for (const [label, build] of badPayloads) {
    it(`fails the same way for ${label}`, async () => {
      const { sql } = await differential(base, (own, other) => ({
        p_target_parent_box_id: null,
        p_cap: 100,
        ...build(own, other),
      }))
      expect(sql.error).not.toBeNull()
    })
  }

  it("reads dates and timestamps in the forms Postgres accepts", async () => {
    await differential(base, () => ({
      p_target_parent_box_id: null,
      p_cap: 100,
      p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
      p_items: [
        collectionItem(TEMP.a, "Timed date", 0, {
          acquisition_date: "2025-04-12 23:30:00+02",
          value_history: [
            { value: 1, recorded_at: "2026-01-02 03:04:05+02" },
            { value: 2, recorded_at: "2026-01-03" },
            { value: "3.5", recorded_at: "2026-01-04T05:06:07.654321" },
          ],
        }),
      ],
      p_wishlist_items: [],
    }))
  })

  it("reports the cap before a late payload error, as the SQL does", async () => {
    const { sql } = await differential({ ...base, filler: 100 }, () => ({
      p_target_parent_box_id: null,
      p_cap: 100,
      p_nodes: [node(TEMP.a, null, "Pasted root", 0)],
      p_items: [collectionItem(TEMP.a, "Tagged", 0, { tag_ids: ["rare"] })],
      p_wishlist_items: [],
    }))
    expect(sql.error).toMatchObject({ message: "item_limit_reached:100:100" })
  })
})
