import { randomUUID } from "node:crypto"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { applyGraphItemPatch } from "@/lib/data/item-edit/neo4j"
import { listItemUpdatedAt } from "@/lib/data/item-edit"
import { createGraphWishlistData } from "./neo4j"
import { createSupabaseWishlistData, listSupabaseWishlistItems } from "./supabase"
import type { CollectionContextPageScope, ServerSupabase, WishlistContextScope } from "./types"

const { mockCreateSupabaseServerClient } = vi.hoisted(() => ({ mockCreateSupabaseServerClient: vi.fn() }))
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: mockCreateSupabaseServerClient }))

import { POST as postCollectionContext } from "@/app/api/agent/collection-context/route"
import { POST as postWishlistContext } from "@/app/api/agent/wishlist-context/route"

type Row = Record<string, unknown>

function byId(a: Row, b: Row): number {
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

/** Embedded arrays have no guaranteed order on either backend. */
function sortEmbeds(rows: Row[]): Row[] {
  return rows.map((row) => {
    const out: Row = { ...row }
    if (Array.isArray(row.photos)) out.photos = (row.photos as Row[]).slice().sort(byId)
    if (Array.isArray(row.item_tags)) {
      out.item_tags = (row.item_tags as { tag: Row }[]).slice().sort((a, b) => byId(a.tag, b.tag))
    }
    return out
  })
}

describe("wishlist and agent-context reads: neo4j matches supabase", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let stranger: SeededCollection
  let owner: string
  let strangerId: string
  let emptyId: string
  const graph = createGraphWishlistData()
  const pgFor = (userId: string) =>
    createSupabaseWishlistData(world.users.find((user) => user.id === userId)!.supabase as unknown as ServerSupabase)

  beforeAll(async () => {
    world = await createParityWorld({ users: 3 })
    owner = world.owner.id
    strangerId = world.users[1].id
    emptyId = world.users[2].id
    seeded = await seedCollection(world, owner, {
      tags: [
        { name: "Rare", color: "red" },
        { name: "Graded", color: "blue" },
      ],
      boxes: [
        {
          name: "Shelf",
          items: [
            {
              name: "Vase",
              description: "blue glaze",
              current_value: 12.5,
              acquisition_price: 10,
              tags: ["Rare", "Graded"],
              photos: 2,
            },
            { name: "Clock", acquisition_date: "2024-02-03" },
            {
              name: "Wish Shelf",
              is_wishlist: true,
              expected_price: 99.99,
              current_value: 80,
              tags: ["Graded"],
              photos: 1,
            },
            { name: "Wish Shelf Two", is_wishlist: true },
          ],
          children: [
            {
              name: "Drawer",
              items: [{ name: "Pen", tags: ["Rare"] }],
              children: [
                { name: "Deep", children: [{ name: "Deeper", items: [{ name: "Deep Coin", current_value: 3 }] }] },
              ],
            },
            {
              name: "Bulk",
              items: Array.from({ length: 27 }, (_, index) => ({ name: `Bulk ${index + 1}` })),
            },
          ],
        },
        { name: "Garage", items: [{ name: "Wrench" }, { name: "Wish Garage", is_wishlist: true, tags: ["Rare"] }] },
        { name: "Empty Box" },
      ],
      rootItems: [
        { name: "Loose Ring", description: "gold", tags: ["Rare"], photos: 1, current_value: 300 },
        { name: "Loose Watch" },
        { name: "Dream Car", is_wishlist: true, tags: ["Rare"], photos: 1, expected_price: 5000 },
        { name: "Dream Boat", is_wishlist: true },
      ],
    })
    stranger = await seedCollection(world, strangerId, {
      tags: [{ name: "Theirs" }],
      boxes: [
        {
          name: "Stranger Box",
          items: [
            { name: "Stranger Item", tags: ["Theirs"] },
            { name: "Stranger Wish", is_wishlist: true },
          ],
          children: [{ name: "Stranger Child", items: [{ name: "Stranger Deep" }] }],
        },
      ],
      rootItems: [{ name: "Stranger Root Wish", is_wishlist: true, photos: 1 }],
    })
    await world.syncGraph()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    if (world) await world.cleanup()
  })

  describe("the wishlist page list", () => {
    it("returns the same rows in the same order, targets and embeds included", async () => {
      const fromPg = await listSupabaseWishlistItems(world.owner.supabase, owner)
      const fromGraph = await graph.listWishlistItems(owner)
      expect(fromPg.length).toBe(5)
      expect(sortEmbeds(fromGraph)).toEqual(sortEmbeds(fromPg))

      const car = fromGraph.find((row) => row.id === seeded.itemIds["Dream Car"])!
      expect(car.wishlist_target_box_id).toBeNull()
      expect(car.box_id).toBeNull()
      expect((car.photos as Row[]).length).toBe(1)
      const shelfWish = fromGraph.find((row) => row.id === seeded.itemIds["Wish Shelf"])!
      expect(shelfWish.wishlist_target_box_id).toBe(seeded.boxIds.Shelf)
      expect(shelfWish.box_id).toBeNull()
    })

    it("never returns another user's items and is empty for a user with none", async () => {
      const ownerRows = await graph.listWishlistItems(owner)
      const strangerIds = Object.values(stranger.itemIds)
      expect(ownerRows.filter((row) => strangerIds.includes(row.id as string))).toEqual([])

      const emptyPg = await listSupabaseWishlistItems(world.users[2].supabase, emptyId)
      expect(emptyPg).toEqual([])
      expect(await graph.listWishlistItems(emptyId)).toEqual([])

      const strangerPg = await listSupabaseWishlistItems(world.users[1].supabase, strangerId)
      expect(sortEmbeds(await graph.listWishlistItems(strangerId))).toEqual(sortEmbeds(strangerPg))
    })
  })

  describe("collection context", () => {
    it("resolves only the user's owned items among the ids", async () => {
      const ids = [
        seeded.itemIds.Vase,
        seeded.itemIds["Deep Coin"],
        seeded.itemIds["Wish Shelf"],
        stranger.itemIds["Stranger Item"],
        randomUUID(),
      ]
      const fromPg = (await pgFor(owner).resolveCollectionItems(owner, ids)) as unknown as Row[]
      const fromGraph = (await graph.resolveCollectionItems(owner, ids)) as unknown as Row[]
      expect(fromPg.map((row) => row.id).sort()).toEqual([seeded.itemIds.Vase, seeded.itemIds["Deep Coin"]].sort())
      expect(sortEmbeds(fromGraph).sort(byId)).toEqual(sortEmbeds(fromPg).sort(byId))
      expect(await graph.resolveCollectionItems(owner, [stranger.itemIds["Stranger Item"], randomUUID()])).toEqual([])
    })

    const scopes: [string, (s: SeededCollection, other: SeededCollection) => CollectionContextPageScope][] = [
      ["root items", () => ({ boxId: null, includeDescendants: false, offset: 0, limit: 25 })],
      ["every owned item, first page", () => ({ boxId: null, includeDescendants: true, offset: 0, limit: 25 })],
      ["every owned item, second page", () => ({ boxId: null, includeDescendants: true, offset: 25, limit: 25 })],
      ["one box", (s) => ({ boxId: s.boxIds.Shelf, includeDescendants: false, offset: 0, limit: 25 })],
      [
        "a box with a deep subtree, first page",
        (s) => ({ boxId: s.boxIds.Shelf, includeDescendants: true, offset: 0, limit: 25 }),
      ],
      [
        "a box with a deep subtree, second page",
        (s) => ({ boxId: s.boxIds.Shelf, includeDescendants: true, offset: 25, limit: 10 }),
      ],
      [
        "a subtree whose items are only deep down",
        (s) => ({ boxId: s.boxIds.Deep, includeDescendants: true, offset: 0, limit: 25 }),
      ],
      [
        "a box with no items",
        (s) => ({ boxId: s.boxIds["Empty Box"], includeDescendants: true, offset: 0, limit: 25 }),
      ],
      [
        "another user's box",
        (_s, other) => ({ boxId: other.boxIds["Stranger Box"], includeDescendants: true, offset: 0, limit: 25 }),
      ],
      [
        "another user's box, no descendants",
        (_s, other) => ({ boxId: other.boxIds["Stranger Box"], includeDescendants: false, offset: 0, limit: 25 }),
      ],
      ["an unknown box", () => ({ boxId: randomUUID(), includeDescendants: true, offset: 0, limit: 25 })],
    ]

    it.each(scopes)("pages %s the same way", async (_label, scopeFor) => {
      const scope = scopeFor(seeded, stranger)
      const fromPg = await pgFor(owner).pageCollectionItems(owner, scope)
      const fromGraph = await graph.pageCollectionItems(owner, scope)
      expect(fromGraph.total).toBe(fromPg.total)
      expect(sortEmbeds(fromGraph.rows as unknown as Row[])).toEqual(sortEmbeds(fromPg.rows as unknown as Row[]))
    })

    it("answers a page past the end with no rows where PostgREST rejects the range", async () => {
      const scope = { boxId: null, includeDescendants: true, offset: 500, limit: 25 }
      // PostgREST answers 416 when the offset passes an exact count, which the route turned into a 500.
      await expect(pgFor(owner).pageCollectionItems(owner, scope)).rejects.toBeDefined()
      expect(await graph.pageCollectionItems(owner, scope)).toEqual({ rows: [], total: 34 })
    })

    it("counts the whole subtree and never another user's items", async () => {
      const page = await graph.pageCollectionItems(owner, {
        boxId: seeded.boxIds.Shelf,
        includeDescendants: true,
        offset: 0,
        limit: 25,
      })
      // Vase, Clock, Pen, Deep Coin and 27 bulk items; wishlist items never count.
      expect(page.total).toBe(31)
      const all = await graph.pageCollectionItems(owner, {
        boxId: null,
        includeDescendants: true,
        offset: 0,
        limit: 25,
      })
      expect(all.total).toBe(34)
      const strangerIds = Object.values(stranger.itemIds)
      expect(all.rows.filter((row) => strangerIds.includes(row.id))).toEqual([])
      const empty = await graph.pageCollectionItems(emptyId, {
        boxId: null,
        includeDescendants: true,
        offset: 0,
        limit: 25,
      })
      expect(empty).toEqual({ rows: [], total: 0 })
    })
  })

  describe("wishlist context", () => {
    const scopes: [string, (s: SeededCollection, other: SeededCollection) => WishlistContextScope][] = [
      ["every item", () => ({ itemIds: null, all: true, boxId: null, offset: 0, limit: 25 })],
      ["every item, paginated", () => ({ itemIds: null, all: true, boxId: null, offset: 1, limit: 2 })],
      ["items with no target", () => ({ itemIds: null, all: false, boxId: null, offset: 0, limit: 25 })],
      ["items targeting one box", (s) => ({ itemIds: null, all: false, boxId: s.boxIds.Shelf, offset: 0, limit: 25 })],
      [
        "items targeting another box",
        (s) => ({ itemIds: null, all: false, boxId: s.boxIds.Garage, offset: 0, limit: 25 }),
      ],
      [
        "items targeting a box nobody targets",
        (s) => ({ itemIds: null, all: false, boxId: s.boxIds.Drawer, offset: 0, limit: 25 }),
      ],
      [
        "another user's box",
        (_s, other) => ({ itemIds: null, all: false, boxId: other.boxIds["Stranger Box"], offset: 0, limit: 25 }),
      ],
      ["an unknown box", () => ({ itemIds: null, all: false, boxId: randomUUID(), offset: 0, limit: 25 })],
      [
        "explicit ids, mixed",
        (s, other) => ({
          itemIds: [
            s.itemIds["Wish Shelf"],
            s.itemIds["Dream Car"],
            s.itemIds.Vase,
            other.itemIds["Stranger Wish"],
            randomUUID(),
          ],
          all: false,
          boxId: null,
          offset: 0,
          limit: 25,
        }),
      ],
    ]

    it.each(scopes)("reads %s the same way", async (_label, scopeFor) => {
      const scope = scopeFor(seeded, stranger)
      const fromPg = await pgFor(owner).readWishlistContext(owner, scope)
      const fromGraph = await graph.readWishlistContext(owner, scope)
      expect(fromGraph.total).toBe(fromPg.total)
      expect(fromGraph.boxNames).toEqual(fromPg.boxNames)
      expect(sortEmbeds(fromGraph.rows as unknown as Row[])).toEqual(sortEmbeds(fromPg.rows as unknown as Row[]))
    })

    it("is empty for a user with none", async () => {
      const scope: WishlistContextScope = { itemIds: null, all: true, boxId: null, offset: 0, limit: 25 }
      expect(await graph.readWishlistContext(emptyId, scope)).toEqual({ rows: [], total: 0, boxNames: {} })
      expect(await pgFor(emptyId).readWishlistContext(emptyId, scope)).toEqual({ rows: [], total: 0, boxNames: {} })
    })
  })

  describe("the agent routes in neo4j mode", () => {
    function signedInAs(userId: string) {
      // The user's real client (RLS applies in supabase mode) with a session that names them.
      const client = Object.create(world.users.find((user) => user.id === userId)!.supabase)
      client.auth = { getUser: vi.fn().mockResolvedValue({ data: { user: { id: userId } } }) }
      mockCreateSupabaseServerClient.mockResolvedValue(client)
    }

    function post(path: string, body: unknown) {
      return new NextRequest(`http://localhost/api/agent/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    }

    it("answers like supabase mode for a subtree, and 404 for another user's box", async () => {
      signedInAs(owner)
      const body = { boxId: seeded.boxIds.Shelf, includeDescendants: true, offset: 0, limit: 25 }
      vi.stubEnv("DATA_BACKEND", "supabase")
      const supabaseRes = await postCollectionContext(post("collection-context", body))
      vi.stubEnv("DATA_BACKEND", "neo4j")
      const graphRes = await postCollectionContext(
        post("collection-context", { ...body, boxId: body.boxId.toUpperCase() })
      )
      expect(graphRes.status).toBe(200)
      const fromSupabase = (await supabaseRes.json()) as { items: Row[] }
      const fromGraph = (await graphRes.json()) as { items: Row[] }
      const sortTags = (items: Row[]) =>
        items.map((item) => ({ ...item, tags: (item.tags as Row[]).slice().sort(byId) }))
      expect(sortTags(fromGraph.items)).toEqual(sortTags(fromSupabase.items))
      expect(fromGraph).toMatchObject({ total: 31, nextOffset: 25 })

      const foreign = await postCollectionContext(
        post("collection-context", { boxId: stranger.boxIds["Stranger Box"] })
      )
      expect(foreign.status).toBe(404)
      const foreignWish = await postWishlistContext(
        post("wishlist-context", { boxId: stranger.boxIds["Stranger Box"] })
      )
      expect(foreignWish.status).toBe(404)
    })

    it("hands the agent the graph's updated_at, which the apply routes' read accepts after a graph edit", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      signedInAs(owner)
      const deps = { service: () => world.service }
      const clockId = seeded.itemIds.Clock
      const wishId = seeded.itemIds["Wish Shelf"]
      const [pgClockBefore] = await listItemUpdatedAt(
        world.owner.supabase as unknown as ServerSupabase,
        owner,
        [clockId],
        false
      )
      // Edit both in the graph only: the graph's clock moves, Postgres's does not.
      await applyGraphItemPatch(owner, { id: clockId, name: "Clock (edited)" }, deps)
      await applyGraphItemPatch(owner, { id: wishId, name: "Wish Shelf (edited)" }, deps)

      const collectionRes = await postCollectionContext(post("collection-context", { itemIds: [clockId] }))
      const [clock] = ((await collectionRes.json()) as { items: { id: string; name: string; updated_at: string }[] })
        .items
      expect(clock.name).toBe("Clock (edited)")
      const [clockNow] = await listItemUpdatedAt(
        world.owner.supabase as unknown as ServerSupabase,
        owner,
        [clockId],
        false
      )
      expect(clock.updated_at).toBe(clockNow.updated_at)

      const wishlistRes = await postWishlistContext(post("wishlist-context", { itemIds: [wishId] }))
      const [wish] = ((await wishlistRes.json()) as { items: { id: string; name: string; updated_at: string }[] }).items
      expect(wish.name).toBe("Wish Shelf (edited)")
      const [wishNow] = await listItemUpdatedAt(
        world.owner.supabase as unknown as ServerSupabase,
        owner,
        [wishId],
        true
      )
      expect(wish.updated_at).toBe(wishNow.updated_at)

      // The paginated reads carry the same value.
      const pageRes = await postCollectionContext(post("collection-context", { boxId: seeded.boxIds.Shelf }))
      const paged = ((await pageRes.json()) as { items: { id: string; updated_at: string }[] }).items.find(
        (item) => item.id === clockId
      )!
      expect(paged.updated_at).toBe(clockNow.updated_at)

      // And it is not Postgres's value, which would have produced a false 409.
      vi.stubEnv("DATA_BACKEND", "supabase")
      const [pgClockAfter] = await listItemUpdatedAt(
        world.owner.supabase as unknown as ServerSupabase,
        owner,
        [clockId],
        false
      )
      expect(pgClockAfter.updated_at).toBe(pgClockBefore.updated_at)
      expect(clock.updated_at).not.toBe(pgClockAfter.updated_at)
    })
  })
})
