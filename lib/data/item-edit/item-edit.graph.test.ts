import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { deletePhotoRowsAndUnreferencedStorage } from "@/lib/api/photo-storage"
import { applyItemPatch } from "@/lib/api/patch-item"
import type { ItemPatch } from "@/lib/item-patch"
import { readRows } from "@/lib/graph/tx"
import {
  comparableSnapshot,
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import {
  applyGraphItemPatch,
  deleteGraphPhoto,
  getGraphOwnedBoxName,
  listGraphItemUpdatedAt,
  type GraphItemEditDeps,
} from "./neo4j"
import { applySupabaseItemPatch, listSupabaseItemUpdatedAt } from "./supabase"

type Side = "pg" | "graph"
type Pg = Parameters<typeof applySupabaseItemPatch>[0]["supabase"]

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error)
    return String((error as { message: unknown }).message)
  return String(error)
}

async function failure(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (error) {
    return messageOf(error)
  }
  throw new Error("expected the call to fail")
}

describe("item-edit slice: applyItemPatch and photo delete on both stores", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let strangerSeeded: SeededCollection
  let owner: string
  let stranger: string
  let capped: string
  let cappedWish: string
  let deps: GraphItemEditDeps
  const startedAt = new Date()

  const pgClient = (userId: string) => world.users.find((user) => user.id === userId)!.supabase as unknown as Pg

  async function revisions(userId: string): Promise<{ pg: bigint; graph: bigint }> {
    const pg = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [userId])
    const graph = await readRows("MATCH (u:User {id: $userId}) RETURN toString(u.sharing_revision) AS r", { userId })
    return { pg: BigInt(pg.rows[0].r), graph: BigInt(graph[0].r as string) }
  }

  /** comparableSnapshot, with the clock of value points written during this test run left out (each store has its own now()). */
  async function comparable(side: Side, userId: string) {
    const snapshot = side === "pg" ? await snapshotPostgres(world, userId) : await snapshotGraph(userId)
    const out = comparableSnapshot(snapshot) as { valuePoints: string[] }
    out.valuePoints = out.valuePoints
      .map((point) => {
        const parts = point.split(" | ")
        return new Date(parts[2]) >= startedAt ? `${parts[0]} | ${parts[1]} | (new)` : point
      })
      .sort()
    return out
  }

  /** Root items exactly: an item has ROOT_ITEM iff it is owned (not wishlist) and in no box. */
  async function expectRootItemsConsistent(userId: string) {
    const rows = await readRows(
      `MATCH (u:User {id: $userId})-[:OWNS]->(i:Item)
       RETURN i.name AS name, EXISTS { (u)-[:ROOT_ITEM]->(i) } AS root,
         NOT EXISTS { (i)-[:IN_BOX]->(:Box) } AND NOT coalesce(i.is_wishlist, false) AS shouldBeRoot`,
      { userId }
    )
    for (const row of rows)
      expect({ name: row.name, root: row.root }).toEqual({ name: row.name, root: row.shouldBeRoot })
  }

  async function expectSame(userId = owner) {
    const fromPg = await comparable("pg", userId)
    const fromGraph = await comparable("graph", userId)
    expect(fromGraph).toEqual(fromPg)
    await expectRootItemsConsistent(userId)
    return fromPg as unknown as {
      items: Record<string, unknown>[]
      itemTags: string[]
      photos: string[]
      valuePoints: string[]
    }
  }

  /**
   * The repo's Postgres has no UPDATE policy on `photos`, so as the signed-in
   * user every photo update (thumbnail flag, url, asset) is silently dropped by
   * RLS. Patches that update photos run the Postgres side as service_role
   * (triggers still fire) so both stores are compared on the intended result.
   */
  let pgAsService = false

  function patchOn(side: Side, userId: string, patch: ItemPatch) {
    if (side === "pg") {
      const supabase = pgAsService ? (world.service as unknown as Pg) : pgClient(userId)
      return applySupabaseItemPatch({ supabase, userId, patch })
    }
    return applyGraphItemPatch(userId, patch, deps)
  }

  /** The same patch on both stores: same end state, both revisions moved. */
  async function bothPatch(patch: ItemPatch, userId = owner, options: { photoUpdates?: boolean } = {}) {
    pgAsService = options.photoUpdates === true
    const before = await revisions(userId)
    const pgResult = await patchOn("pg", userId, patch)
    const graphResult = await patchOn("graph", userId, patch)
    pgAsService = false
    expect(graphResult.itemId).toBe(pgResult.itemId.toLowerCase())
    const after = await revisions(userId)
    expect(after.pg > before.pg).toBe(true)
    expect(after.graph > before.graph).toBe(true)
    return expectSame(userId)
  }

  /** A patch both stores reject: same message, nothing changed in the graph, no revision bump there. */
  async function bothReject(patch: ItemPatch, userId = owner): Promise<string> {
    const before = await revisions(userId)
    const graphBefore = await comparable("graph", userId)
    const pgMessage = await failure(() => patchOn("pg", userId, patch))
    const graphMessage = await failure(() => patchOn("graph", userId, patch))
    expect(graphMessage).toBe(pgMessage)
    expect((await revisions(userId)).graph).toBe(before.graph)
    expect(await comparable("graph", userId)).toEqual(graphBefore)
    await expectSame(userId)
    return pgMessage
  }

  function item(name: string, snapshot: { items: Record<string, unknown>[] }) {
    const row = snapshot.items.find((candidate) => candidate.name === name)
    if (!row) throw new Error(`no item ${name}`)
    return row
  }

  async function photoIds(itemId: string): Promise<string[]> {
    const result = await world.pg.query("SELECT id FROM public.photos WHERE item_id = $1 ORDER BY uploaded_at, id", [
      itemId,
    ])
    return result.rows.map((row) => row.id as string)
  }

  beforeAll(async () => {
    world = await createParityWorld({ users: 3 })
    owner = world.users[0].id
    stranger = world.users[1].id
    capped = world.users[2].id
    deps = { service: () => world.service }

    seeded = await seedCollection(world, owner, {
      tags: [{ name: "Red", color: "red" }, { name: "Blue" }, { name: "Green", color: "green" }],
      boxes: [
        {
          name: "Shelf",
          items: [
            {
              name: "Vase",
              tags: ["Red"],
              values: [{ value: 100, recorded_at: "2025-01-01T00:00:00Z" }],
              photos: 3,
              current_value: 100,
            },
            { name: "Clock" },
            { name: "Lamp", photos: 2 },
          ],
        },
        { name: "Cabinet" },
        { name: "PublicWishes", items: [{ name: "Wish Public", is_wishlist: true }] },
        {
          name: "FriendWishes",
          items: [
            { name: "Wish Friends", is_wishlist: true },
            { name: "Wish Acquired", is_wishlist: true },
          ],
        },
        { name: "PrivateWishes", items: [{ name: "Wish Private", is_wishlist: true }] },
      ],
      rootItems: [
        { name: "Loose", photos: 1 },
        { name: "Wish Root", is_wishlist: true },
      ],
    })
    // A box cannot be wider than its container: open the root first.
    await world.pg.query("UPDATE public.user_settings SET root_wishlist_visibility = 'public' WHERE user_id = $1", [
      owner,
    ])
    await world.pg.query("UPDATE public.boxes SET wishlist_visibility = 'public' WHERE id = $1", [
      seeded.boxIds.PublicWishes,
    ])
    await world.pg.query("UPDATE public.boxes SET wishlist_visibility = 'friends' WHERE id = $1", [
      seeded.boxIds.FriendWishes,
    ])

    strangerSeeded = await seedCollection(world, stranger, {
      tags: [{ name: "Stranger Tag" }],
      boxes: [{ name: "Stranger Box", items: [{ name: "Stranger Item", photos: 1 }] }],
    })

    // A free-tier user at the cap: 100 owned items (superuser inserts skip the cap trigger) and one wish.
    await world.pg.query(
      `INSERT INTO public.items (user_id, name, position)
       SELECT $1, 'Bulk ' || n, n FROM generate_series(1, 100) AS n`,
      [capped]
    )
    const capSeed = await seedCollection(world, capped, { rootItems: [{ name: "Capped Wish", is_wishlist: true }] })
    cappedWish = capSeed.itemIds["Capped Wish"]

    await world.syncGraph()
    await expectSame()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    if (!world) return
    // Photos that point at a registered asset block the media_assets clean-up.
    await world.pg.query(
      "DELETE FROM public.photos p USING public.items i WHERE i.id = p.item_id AND i.user_id = ANY($1::uuid[]) AND p.asset_id IS NOT NULL",
      [world.users.map((user) => user.id)]
    )
    await world.cleanup()
  })

  it("updates scalar fields", async () => {
    const snapshot = await bothPatch({
      id: seeded.itemIds.Clock,
      name: "  Clock Renamed  ",
      description: "Brass",
      acquisition_date: "2024-03-05",
      acquisition_price: 12.345,
      expected_price: null,
    })
    const clock = item("Clock Renamed", snapshot)
    expect(clock.description).toBe("Brass")
    expect(clock.acquisition_date).toBe("2024-03-05")
    expect(clock.acquisition_price).toBe(12.35)
  })

  it("adds a value point when the value changes, and none when it does not", async () => {
    let snapshot = await bothPatch({ id: seeded.itemIds.Vase, current_value: 150 })
    expect(snapshot.valuePoints.filter((point) => point.indexOf("Vase |") === 0)).toHaveLength(2)
    snapshot = await bothPatch({ id: seeded.itemIds.Vase, current_value: 150 })
    expect(snapshot.valuePoints.filter((point) => point.indexOf("Vase |") === 0)).toHaveLength(2)
    expect(item("Vase", snapshot).current_value).toBe(150)
  })

  it("adds, removes and re-thumbnails photos", async () => {
    const [first, second, third] = await photoIds(seeded.itemIds.Vase)
    const snapshot = await bothPatch(
      {
        id: seeded.itemIds.Vase,
        photos: {
          delete: [first],
          update: [{ id: third, is_thumbnail: true }],
          create: [
            { url: "https://example.invalid/new-a.jpg", storage_path: null, is_thumbnail: false },
            { url: "https://example.invalid/new-b.jpg", storage_path: `${owner}/items/new-b.jpg`, is_thumbnail: false },
          ],
        },
      },
      owner,
      { photoUpdates: true }
    )
    expect(snapshot.photos.filter((photo) => photo.indexOf("Vase |") === 0)).toHaveLength(4)
    expect(item("Vase", snapshot).thumbnail_url).toBe(`https://example.invalid/${seeded.itemIds.Vase}/2.jpg`)
    expect(second).toBeTruthy()
  })

  it("keeps one thumbnail and picks one when the last is removed", async () => {
    const [first, second] = await photoIds(seeded.itemIds.Lamp)
    let snapshot = await bothPatch({ id: seeded.itemIds.Lamp, photos: { delete: [first] } }, owner, {
      photoUpdates: true,
    })
    expect(item("Lamp", snapshot).thumbnail_url).toBe(`https://example.invalid/${seeded.itemIds.Lamp}/1.jpg`)
    expect(snapshot.photos).toContain("Lamp | thumbnail")
    snapshot = await bothPatch({ id: seeded.itemIds.Lamp, photos: { delete: [second] } }, owner, { photoUpdates: true })
    expect(item("Lamp", snapshot).thumbnail_url).toBeNull()
  })

  it("diffs the tag set and ignores tags that are not the user's", async () => {
    const snapshot = await bothPatch({
      id: seeded.itemIds.Vase,
      tag_ids: [seeded.tagIds.Blue, seeded.tagIds.Green, strangerSeeded.tagIds["Stranger Tag"], randomUUID()],
    })
    expect(snapshot.itemTags.filter((pair) => pair.indexOf("Vase #") === 0)).toEqual(["Vase # Blue", "Vase # Green"])
  })

  it("moves an item to another box and back to the root", async () => {
    let snapshot = await bothPatch({ id: seeded.itemIds.Loose, box_id: seeded.boxIds.Cabinet })
    expect(item("Loose", snapshot).box).toBe("Cabinet")
    snapshot = await bothPatch({ id: seeded.itemIds.Loose, box_id: null })
    expect(item("Loose", snapshot).box).toBeNull()
  })

  it("retargets a wishlist item to a narrower box and detaches it with its audience", async () => {
    let snapshot = await bothPatch({
      id: seeded.itemIds["Wish Public"],
      wishlist_target_box_id: seeded.boxIds.FriendWishes,
    })
    expect(item("Wish Public", snapshot).wishlist_target).toBe("FriendWishes")
    snapshot = await bothPatch({ id: seeded.itemIds["Wish Public"], wishlist_target_box_id: null })
    expect(item("Wish Public", snapshot).wishlist_detached_visibility).toBe("friends")
    // Detached with a friends audience: a public target would widen it.
    expect(
      await bothReject({ id: seeded.itemIds["Wish Public"], wishlist_target_box_id: seeded.boxIds.PublicWishes })
    ).toBe("privacy_conflict")
    snapshot = await bothPatch({
      id: seeded.itemIds["Wish Public"],
      wishlist_target_box_id: seeded.boxIds.PrivateWishes,
    })
    expect(item("Wish Public", snapshot).wishlist_detached_visibility).toBeNull()
  })

  it("rejects a retarget that widens the audience", async () => {
    expect(
      await bothReject({ id: seeded.itemIds["Wish Private"], wishlist_target_box_id: seeded.boxIds.PublicWishes })
    ).toBe("privacy_conflict")
    expect(
      await bothReject({ id: seeded.itemIds["Wish Friends"], wishlist_target_box_id: seeded.boxIds.PublicWishes })
    ).toBe("privacy_conflict")
    // Under the public root, an untargeted wish may move into any box.
    const snapshot = await bothPatch({
      id: seeded.itemIds["Wish Root"],
      wishlist_target_box_id: seeded.boxIds.FriendWishes,
    })
    expect(item("Wish Root", snapshot).wishlist_target).toBe("FriendWishes")
  })

  it("marks a wishlist item as acquired under the cap", async () => {
    const snapshot = await bothPatch({
      id: seeded.itemIds["Wish Acquired"],
      is_wishlist: false,
      acquisition_date: "2026-11-30",
      acquisition_price: 40,
      box_id: seeded.boxIds.Shelf,
      wishlist_target_box_id: null,
    })
    const acquired = item("Wish Acquired", snapshot)
    expect(acquired.is_wishlist).toBe(false)
    expect(acquired.box).toBe("Shelf")
    expect(acquired.wishlist_detached_visibility).toBe("friends")
  })

  it("rejects mark-acquired at the cap", async () => {
    const message = await bothReject(
      {
        id: cappedWish,
        is_wishlist: false,
        acquisition_date: "2026-11-30",
        acquisition_price: null,
        box_id: null,
        wishlist_target_box_id: null,
      },
      capped
    )
    expect(message).toBe("Item limit reached: 100 of 100 items used")
  })

  it("validates photo assets the way guard_photo_asset does", async () => {
    const assetId = randomUUID()
    const objectPath = `${owner}/items/${assetId}.jpg`
    await world.pg.query(
      `INSERT INTO public.media_assets (id, owner_id, bucket, object_path, mime, byte_size, state)
       VALUES ($1, $2, 'item-photos', $3, 'image/jpeg', 10, 'ready')`,
      [assetId, owner, objectPath]
    )
    expect(
      await bothReject({
        id: seeded.itemIds.Clock,
        photos: {
          create: [
            {
              url: "https://example.invalid/bad.jpg",
              storage_path: objectPath,
              asset_id: randomUUID(),
              is_thumbnail: true,
            },
          ],
        },
      })
    ).toBe("invalid media reference")
    expect(
      await bothReject({
        id: seeded.itemIds.Clock,
        photos: {
          create: [
            {
              url: "https://example.invalid/bad.jpg",
              storage_path: `${owner}/items/other.jpg`,
              asset_id: assetId,
              is_thumbnail: true,
            },
          ],
        },
      })
    ).toBe("invalid media reference")
    const snapshot = await bothPatch({
      id: seeded.itemIds.Clock,
      photos: {
        create: [
          { url: "https://example.invalid/asset.jpg", storage_path: objectPath, asset_id: assetId, is_thumbnail: true },
        ],
      },
    })
    expect(item("Clock Renamed", snapshot).thumbnail_url).toBe("https://example.invalid/asset.jpg")
  })

  it("rejects other users' and unknown ids the same way", async () => {
    expect(await bothReject({ id: strangerSeeded.itemIds["Stranger Item"], name: "Mine now" })).toBe("Item not found")
    expect(await bothReject({ id: randomUUID(), name: "Ghost" })).toBe("Item not found")
    expect(await bothReject({ id: "not-a-uuid", name: "Ghost" })).toBe(
      'invalid input syntax for type uuid: "not-a-uuid"'
    )
    // The item is looked up before a bad tag id is met.
    expect(await bothReject({ id: randomUUID(), tag_ids: ["not-a-tag"] })).toBe("Item not found")
    expect(await bothReject({ id: seeded.itemIds.Clock, box_id: strangerSeeded.boxIds["Stranger Box"] })).toBe(
      "invalid collection target"
    )
    expect(await bothReject({ id: seeded.itemIds.Clock, box_id: randomUUID() })).toBe("invalid collection target")
    expect(
      await bothReject({
        id: seeded.itemIds["Wish Private"],
        wishlist_target_box_id: strangerSeeded.boxIds["Stranger Box"],
      })
    ).toBe("invalid wishlist target")
    expect(await bothReject({ id: seeded.itemIds.Clock, wishlist_target_box_id: seeded.boxIds.Cabinet })).toBe(
      'new row for relation "items" violates check constraint "items_wishlist_target_requires_wishlist"'
    )
    expect(await bothReject({ id: seeded.itemIds.Clock, name: "   " })).toBe("Name is required")
  })

  it("deletes one photo and leaves other users' photos alone", async () => {
    const [photoId] = await photoIds(seeded.itemIds.Vase)
    const row = await world.pg.query("SELECT id, storage_path, asset_id FROM public.photos WHERE id = $1", [photoId])
    const before = await revisions(owner)
    await deletePhotoRowsAndUnreferencedStorage(pgClient(owner), owner, row.rows)
    const deleted = await deleteGraphPhoto(owner, photoId.toUpperCase())
    expect(deleted).toEqual({
      id: photoId,
      storage_path: row.rows[0].storage_path,
      asset_id: null,
      path_still_referenced: false,
    })
    const after = await revisions(owner)
    expect(after.graph > before.graph).toBe(true)
    await expectSame()

    const [strangerPhoto] = await photoIds(strangerSeeded.itemIds["Stranger Item"])
    const strangerBefore = await revisions(stranger)
    const ownerBefore = await revisions(owner)
    expect(await deleteGraphPhoto(owner, strangerPhoto)).toBeNull()
    expect(await deleteGraphPhoto(owner, randomUUID())).toBeNull()
    expect((await revisions(stranger)).graph).toBe(strangerBefore.graph)
    expect((await revisions(owner)).graph).toBe(ownerBefore.graph)
    await expectSame(stranger)
  })

  // neo4j mode has one deletion path, the GC queue (lib/data/media-release, covered by its own graph test).
  it("never touches storage from the graph, whether or not the graph owns it", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    const remove = vi.fn().mockResolvedValue({ error: null })
    const supabase = { storage: { from: vi.fn(() => ({ remove })) } } as unknown as Pg
    // Graph ids: photos created by earlier patches have different ids in each store.
    const filed = await readRows(
      `MATCH (:User {id: $owner})-[:OWNS]->(:Item {id: $itemId})-[:HAS_PHOTO]->(p:Photo)
       WHERE p.storage_path IS NOT NULL AND p.asset_id IS NULL
       RETURN p.id AS id, p.storage_path AS path ORDER BY p.id`,
      { owner, itemId: seeded.itemIds.Vase }
    )
    expect(filed.length).toBeGreaterThanOrEqual(2)
    const [first, second] = filed as { id: string; path: string }[]

    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    await applyItemPatch({
      supabase,
      userId: owner,
      patch: { id: seeded.itemIds.Vase, photos: { delete: [first.id] } },
      graphDeps: deps,
    })
    expect(remove).not.toHaveBeenCalled()

    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    await applyItemPatch({
      supabase,
      userId: owner,
      patch: { id: seeded.itemIds.Vase, photos: { delete: [second.id] } },
      graphDeps: deps,
    })
    expect(remove).not.toHaveBeenCalled()
    expect(supabase.storage.from).not.toHaveBeenCalled()
  })

  it("reads updated_at and box names like PostgREST, anchored on the user", async () => {
    const ids = [
      seeded.itemIds.Clock,
      seeded.itemIds["Wish Private"],
      strangerSeeded.itemIds["Stranger Item"],
      randomUUID(),
    ]
    for (const wishlist of [false, true]) {
      const fromPg = await listSupabaseItemUpdatedAt(pgClient(owner), owner, ids, wishlist)
      // The graph's own writes moved its clocks; compare against a fresh copy.
      await world.syncGraph()
      const fromGraph = await listGraphItemUpdatedAt(owner, ids, wishlist)
      const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1)
      expect(fromGraph.sort(byId)).toEqual(fromPg.sort(byId))
    }
    expect(await getGraphOwnedBoxName(owner, seeded.boxIds.Cabinet.toUpperCase())).toBe("Cabinet")
    expect(await getGraphOwnedBoxName(owner, strangerSeeded.boxIds["Stranger Box"])).toBeNull()
  })
})
