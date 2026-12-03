import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { deleteItems } from "@/lib/api/delete-item"
import { moveItems } from "@/lib/api/move-item"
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

type Supabase = Parameters<typeof moveItems>[0]
type Side = "pg" | "graph"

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

/** A storage stub that records which paths each side asked to remove. */
function storageSpy() {
  const removed: string[][] = []
  const from = vi.fn(() => ({
    remove: vi.fn(async (paths: string[]) => {
      removed.push(paths.slice().sort())
      return { data: [], error: null }
    }),
  }))
  return { from, removed }
}

/** `client` with `storage` replaced, so no test reaches a real bucket. */
function withStorage<T extends object>(client: T, storage: { from: unknown }): T {
  return new Proxy(client, {
    get(target, key, receiver) {
      if (key === "storage") return storage
      return Reflect.get(target, key, receiver)
    },
  })
}

/** neo4j mode must not use the Supabase client for data; any access other than `storage` fails the test. */
function graphOnlyClient(storage: { from: unknown }): Supabase {
  return new Proxy({} as object, {
    get(_target, key) {
      if (key === "storage") return storage
      if (key === "then") return undefined
      throw new Error(`neo4j mode touched supabase.${String(key)}`)
    },
  }) as Supabase
}

describe("item-move slice: move and delete items", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let theirs: SeededCollection
  let owner: string
  let stranger: string
  let pgStorage: ReturnType<typeof storageSpy>
  let graphStorage: ReturnType<typeof storageSpy>

  async function revisions(): Promise<{ pg: bigint; graph: bigint }> {
    const pg = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [owner])
    const graph = await readRows("MATCH (u:User {id: $owner}) RETURN toString(u.sharing_revision) AS r", { owner })
    return { pg: BigInt(pg.rows[0].r), graph: BigInt(graph[0].r as string) }
  }

  async function expectSameCollection() {
    const fromPg = comparableSnapshot(await snapshotPostgres(world, owner))
    const fromGraph = comparableSnapshot(await snapshotGraph(owner))
    expect(fromGraph).toEqual(fromPg)
    return fromPg as { items: Record<string, unknown>[]; photos: string[]; valuePoints: string[]; itemTags: string[] }
  }

  function itemRow(snapshot: { items: Record<string, unknown>[] }, name: string) {
    const row = snapshot.items.find((item) => item.name === name)
    if (!row) throw new Error(`no item ${name} in snapshot`)
    return row
  }

  /** Run `work` through the real `lib/api` entry point with the backend switched for that side. */
  function onSide<T>(side: Side, work: (client: Supabase) => Promise<T>): Promise<T> {
    vi.stubEnv("DATA_BACKEND", side === "pg" ? "supabase" : "neo4j")
    if (side === "pg") return work(withStorage(world.owner.supabase, pgStorage) as unknown as Supabase)
    return work(graphOnlyClient(graphStorage))
  }

  const move = (side: Side, itemIds: string[], target: string | null) =>
    onSide(side, (client) => moveItems(client, owner, itemIds, target))
  const remove = (side: Side, itemIds: string[]) => onSide(side, (client) => deleteItems(client, owner, itemIds))

  /** Apply a write to both stores: same result, both revisions forward, same collection afterwards. */
  async function bothWrite(write: (side: Side) => Promise<unknown>) {
    const before = await revisions()
    const pgResult = await write("pg")
    const graphResult = await write("graph")
    const after = await revisions()
    expect(after.pg > before.pg).toBe(true)
    expect(after.graph > before.graph).toBe(true)
    return { pgResult, graphResult, snapshot: await expectSameCollection() }
  }

  /** Apply a write that must fail on both stores: nothing changes and the graph revision stays put. Returns both messages. */
  async function bothReject(write: (side: Side) => Promise<unknown>) {
    const before = await revisions()
    const snapshotBefore = comparableSnapshot(await snapshotGraph(owner))
    const pgMessage = await failure(() => write("pg"))
    const graphMessage = await failure(() => write("graph"))
    const after = await revisions()
    expect(after.pg).toBe(before.pg)
    expect(after.graph).toBe(before.graph)
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(snapshotBefore)
    await expectSameCollection()
    return { pgMessage, graphMessage }
  }

  async function graphCount(cypher: string, params: Record<string, unknown>): Promise<number> {
    const rows = await readRows(cypher, params)
    return Number(rows[0].n)
  }

  beforeAll(async () => {
    pgStorage = storageSpy()
    graphStorage = storageSpy()
    world = await createParityWorld({ users: 2 })
    owner = world.owner.id
    stranger = world.users[1].id
    await world.pg.query(
      "UPDATE public.user_settings SET root_collection_visibility = 'public', root_wishlist_visibility = 'public' WHERE user_id = $1",
      [owner]
    )
    seeded = await seedCollection(world, owner, {
      tags: [{ name: "im-red" }, { name: "im-blue" }],
      boxes: [
        {
          name: "Shelf",
          items: [
            { name: "mv-a", tags: ["im-red"], values: [{ value: 5, recorded_at: "2026-01-01T00:00:00Z" }], photos: 1 },
            { name: "mv-b", current_value: 7 },
            { name: "wish-shelf", is_wishlist: true, expected_price: 30 },
          ],
          children: [{ name: "Drawer", items: [{ name: "mv-c" }] }],
        },
        { name: "Vault", items: [{ name: "wish-vault", is_wishlist: true }] },
        {
          name: "Bin",
          items: [
            {
              name: "del-1",
              tags: ["im-red", "im-blue"],
              values: [
                { value: 1, recorded_at: "2026-02-01T00:00:00Z" },
                { value: 2, recorded_at: "2026-03-01T00:00:00Z" },
              ],
              photos: 2,
            },
            { name: "del-2", photos: 1, tags: ["im-blue"] },
            { name: "keep-shared" },
            { name: "del-3", photos: 2, values: [{ value: 9, recorded_at: "2026-04-01T00:00:00Z" }] },
            { name: "keep-shared-2" },
          ],
        },
      ],
      rootItems: [{ name: "mv-root" }, { name: "wish-loose", is_wishlist: true }],
    })
    // Shelf inherits the public root wishlist audience; Vault is narrowed to private.
    await world.pg.query(
      "UPDATE public.boxes SET wishlist_visibility = 'private', collection_visibility = 'private' WHERE id = $1",
      [seeded.boxIds.Vault]
    )
    // Copy/paste leaves two items pointing at one file: keep-shared reuses del-1's first photo, keep-shared-2 del-3's.
    for (const [keeper, source] of [
      ["keep-shared", "del-1"],
      ["keep-shared-2", "del-3"],
    ]) {
      await world.pg.query(
        `INSERT INTO public.photos (item_id, url, storage_path, is_thumbnail)
         SELECT $1, url, storage_path, true FROM public.photos WHERE item_id = $2 AND is_thumbnail`,
        [seeded.itemIds[keeper], seeded.itemIds[source]]
      )
    }
    theirs = await seedCollection(world, stranger, { boxes: [{ name: "Theirs", items: [{ name: "their-item" }] }] })
    await world.syncGraph()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await world?.cleanup()
  })

  it("starts from the same collection on both stores", async () => {
    const snapshot = await expectSameCollection()
    expect(itemRow(snapshot, "wish-shelf").wishlist_target).toBe("Shelf")
    expect(itemRow(snapshot, "wish-loose").wishlist_target).toBeNull()
  })

  describe("move", () => {
    it("moves one item between boxes", async () => {
      const { pgResult, graphResult, snapshot } = await bothWrite((side) =>
        move(side, [seeded.itemIds["mv-a"]], seeded.boxIds.Drawer)
      )
      expect(graphResult).toEqual(pgResult)
      expect(pgResult).toEqual({ movedCount: 1 })
      expect(itemRow(snapshot, "mv-a").box).toBe("Drawer")
      // Photos, tags and history travel with the item.
      expect(snapshot.itemTags).toContain("mv-a # im-red")
    })

    it("moves several items to the root", async () => {
      const ids = [seeded.itemIds["mv-a"], seeded.itemIds["mv-b"], seeded.itemIds["mv-c"]]
      const { pgResult, graphResult, snapshot } = await bothWrite((side) => move(side, ids, null))
      expect(graphResult).toEqual(pgResult)
      expect(pgResult).toEqual({ movedCount: 3 })
      for (const name of ["mv-a", "mv-b", "mv-c"]) expect(itemRow(snapshot, name).box).toBeNull()
      const rootItems = await readRows("MATCH (:User {id: $owner})-[:ROOT_ITEM]->(i:Item) RETURN i.name AS name", {
        owner,
      })
      expect(rootItems.map((row) => row.name).sort()).toEqual(["mv-a", "mv-b", "mv-c", "mv-root"])
    })

    it("moves items from the root into a box, accepting upper-case ids", async () => {
      const ids = [seeded.itemIds["mv-root"].toUpperCase(), seeded.itemIds["mv-a"]]
      const { pgResult, graphResult, snapshot } = await bothWrite((side) =>
        move(side, ids, seeded.boxIds.Vault.toUpperCase())
      )
      expect(graphResult).toEqual(pgResult)
      expect(itemRow(snapshot, "mv-root").box).toBe("Vault")
      expect(
        await graphCount("MATCH (:User {id: $owner})-[r:ROOT_ITEM]->(:Item {id: $id}) RETURN count(r) AS n", {
          owner,
          id: seeded.itemIds["mv-root"],
        })
      ).toBe(0)
    })

    // The move updates `box_id` only, on both backends: a wishlist item's target and detached audience stay as they were,
    // so `guard_item_targets` sees no retarget and there is no privacy_conflict to raise, whichever way the audience goes.
    it("moves a wishlist item to a box with a narrower wishlist audience without retargeting it", async () => {
      const { pgResult, graphResult, snapshot } = await bothWrite((side) =>
        move(side, [seeded.itemIds["wish-shelf"]], seeded.boxIds.Vault)
      )
      expect(graphResult).toEqual(pgResult)
      expect(itemRow(snapshot, "wish-shelf")).toMatchObject({
        box: "Vault",
        wishlist_target: "Shelf",
        wishlist_detached_visibility: null,
      })
    })

    it("moves a wishlist item to a box with a wider wishlist audience the same way on both backends", async () => {
      const { pgResult, graphResult, snapshot } = await bothWrite((side) =>
        move(side, [seeded.itemIds["wish-vault"]], seeded.boxIds.Shelf)
      )
      expect(graphResult).toEqual(pgResult)
      expect(itemRow(snapshot, "wish-vault")).toMatchObject({ box: "Shelf", wishlist_target: "Vault" })
    })

    it("moves wishlist items out of every box without giving them a ROOT_ITEM link", async () => {
      const ids = [seeded.itemIds["wish-vault"], seeded.itemIds["wish-loose"]]
      const { pgResult, graphResult, snapshot } = await bothWrite((side) => move(side, ids, null))
      expect(graphResult).toEqual(pgResult)
      expect(itemRow(snapshot, "wish-vault")).toMatchObject({ box: null, wishlist_target: "Vault" })
      expect(itemRow(snapshot, "wish-loose")).toMatchObject({ box: null, wishlist_target: null })
      expect(
        await graphCount(
          "MATCH (:User {id: $owner})-[r:ROOT_ITEM]->(i:Item) WHERE i.is_wishlist RETURN count(r) AS n",
          { owner }
        )
      ).toBe(0)
    })

    it("rejects a batch that names another user's item", async () => {
      const { pgMessage, graphMessage } = await bothReject((side) =>
        move(side, [seeded.itemIds["mv-b"], theirs.itemIds["their-item"]], seeded.boxIds.Shelf)
      )
      expect(graphMessage).toBe(pgMessage)
      expect(pgMessage).toBe("Some items not found or do not belong to user")
    })

    it("rejects a batch with an unknown item id or the same id twice", async () => {
      for (const ids of [
        [seeded.itemIds["mv-b"], randomUUID()],
        [seeded.itemIds["mv-b"], seeded.itemIds["mv-b"]],
      ]) {
        const { pgMessage, graphMessage } = await bothReject((side) => move(side, ids, seeded.boxIds.Shelf))
        expect(graphMessage).toBe(pgMessage)
      }
    })

    it("leaves another user's single item alone and reports it moved, as RLS does", async () => {
      for (const id of [theirs.itemIds["their-item"], randomUUID()]) {
        const before = await revisions()
        const pgResult = await move("pg", [id], seeded.boxIds.Shelf)
        const graphResult = await move("graph", [id], seeded.boxIds.Shelf)
        expect(graphResult).toEqual(pgResult)
        expect(pgResult).toEqual({ movedCount: 1 })
        expect(await revisions()).toEqual(before)
      }
      const theirItem = await readRows("MATCH (i:Item {id: $id})-[:IN_BOX]->(b:Box) RETURN b.id AS box", {
        id: theirs.itemIds["their-item"],
      })
      expect(theirItem).toEqual([{ box: theirs.boxIds.Theirs }])
      await expectSameCollection()
    })

    it("rejects another user's box and an unknown box as the target", async () => {
      for (const target of [theirs.boxIds.Theirs, randomUUID()]) {
        for (const ids of [[seeded.itemIds["mv-b"]], [seeded.itemIds["mv-b"], seeded.itemIds["mv-c"]]]) {
          const { pgMessage, graphMessage } = await bothReject((side) => move(side, ids, target))
          expect(graphMessage).toBe(pgMessage)
          expect(pgMessage).toBe("invalid collection target")
        }
      }
    })

    it("rejects malformed ids on both backends without touching either store", async () => {
      const cases: [string[], string | null][] = [
        [["not-a-uuid"], seeded.boxIds.Shelf],
        [[seeded.itemIds["mv-b"], "nope"], null],
        [[seeded.itemIds["mv-b"]], "not-a-box"],
      ]
      for (const [ids, target] of cases) {
        const { graphMessage } = await bothReject((side) => move(side, ids, target))
        expect(["Invalid item id", "Invalid box id"]).toContain(graphMessage)
      }
    })
  })

  describe("delete", () => {
    async function photoRows(names: string[]) {
      const result = await world.pg.query(
        "SELECT id, storage_path FROM public.photos WHERE item_id = ANY($1::uuid[]) ORDER BY storage_path",
        [names.map((name) => seeded.itemIds[name])]
      )
      return result.rows as { id: string; storage_path: string }[]
    }

    it("deletes items with photos, tags and history and removes no file while the graph does not own storage", async () => {
      pgStorage = storageSpy()
      graphStorage = storageSpy()
      const photos = await photoRows(["del-1", "del-2"])
      expect(photos).toHaveLength(3)
      const ids = [seeded.itemIds["del-1"], seeded.itemIds["del-2"]]
      const { pgResult, graphResult, snapshot } = await bothWrite((side) => remove(side, ids))

      expect(snapshot.items.map((item) => item.name)).not.toContain("del-1")
      const gone = (line: string) => line.indexOf("del-1 ") === 0 || line.indexOf("del-2 ") === 0
      expect(snapshot.itemTags.filter(gone)).toEqual([])
      expect(snapshot.photos.filter(gone)).toEqual([])
      expect(snapshot.valuePoints.filter(gone)).toEqual([])
      // keep-shared still has its photo, which points at del-1's file.
      expect(snapshot.photos).toContain("keep-shared | thumbnail")

      // Supabase removes the two files nothing references any more; the shared one stays.
      const sharedPath = (
        await world.pg.query("SELECT storage_path FROM public.photos WHERE item_id = $1", [
          seeded.itemIds["keep-shared"],
        ])
      ).rows[0].storage_path as string
      const expected = photos
        .map((photo) => photo.storage_path)
        .filter((path) => path !== sharedPath)
        .sort()
      expect(pgStorage.removed).toEqual([expected])
      expect(pgResult).toEqual({ deletedPhotos: 2, deletedCount: 2 })

      // neo4j mode: same rows gone, but GRAPH_OWNS_STORAGE is unset, so storage is never called.
      expect(graphStorage.from).not.toHaveBeenCalled()
      expect(graphResult).toEqual({ deletedPhotos: 0, deletedCount: 2 })

      // No orphaned photo or value nodes are left behind in the graph.
      expect(
        await graphCount("MATCH (p:Photo) WHERE p.id IN $ids RETURN count(p) AS n", {
          ids: photos.map((photo) => photo.id),
        })
      ).toBe(0)
      expect(await graphCount("MATCH (i:Item) WHERE i.id IN $ids RETURN count(i) AS n", { ids })).toBe(0)
      expect(await graphCount("MATCH (:User {id: $owner})-[:OWNS]->(t:Tag) RETURN count(t) AS n", { owner })).toBe(2)
    })

    // neo4j mode has one deletion path, the GC queue (lib/data/media-release, covered by its own graph test):
    // the graph side never removes a file, even an unregistered one Supabase mode would remove.
    it("removes no file from the graph side once the graph owns storage, where Supabase removes the unshared one", async () => {
      vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
      pgStorage = storageSpy()
      graphStorage = storageSpy()
      const valueIds = (
        await world.pg.query("SELECT id FROM public.value_history WHERE item_id = $1", [seeded.itemIds["del-3"]])
      ).rows.map((row) => row.id as string)
      const ids = [seeded.itemIds["del-3"]]
      const { pgResult, graphResult } = await bothWrite((side) => remove(side, ids))
      expect(pgResult).toEqual({ deletedPhotos: 1, deletedCount: 1 })
      expect(graphResult).toEqual({ deletedPhotos: 0, deletedCount: 1 })
      expect(pgStorage.removed[0]).toHaveLength(1)
      expect(graphStorage.removed).toEqual([])
      expect(await graphCount("MATCH (v:ValuePoint) WHERE v.id IN $ids RETURN count(v) AS n", { ids: valueIds })).toBe(
        0
      )
    })

    it("rejects another user's item, an unknown id and a repeated id without deleting anything", async () => {
      pgStorage = storageSpy()
      graphStorage = storageSpy()
      for (const ids of [
        [seeded.itemIds["mv-b"], theirs.itemIds["their-item"]],
        [theirs.itemIds["their-item"]],
        [randomUUID()],
        [seeded.itemIds["mv-b"], seeded.itemIds["mv-b"]],
      ]) {
        const { pgMessage, graphMessage } = await bothReject((side) => remove(side, ids))
        expect(graphMessage).toBe(pgMessage)
        expect(pgMessage).toBe("Some items not found or do not belong to user")
      }
      expect(graphStorage.from).not.toHaveBeenCalled()
      expect(
        await graphCount("MATCH (i:Item {id: $id}) WHERE i.user_id = $stranger RETURN count(i) AS n", {
          id: theirs.itemIds["their-item"],
          stranger,
        })
      ).toBe(1)
    })

    it("rejects malformed ids on both backends", async () => {
      graphStorage = storageSpy()
      for (const ids of [["not-a-uuid"], [seeded.itemIds["mv-b"], ""]]) {
        const { graphMessage } = await bothReject((side) => remove(side, ids))
        expect(graphMessage).toBe("Invalid item id")
      }
      expect(graphStorage.from).not.toHaveBeenCalled()
    })
  })
})
