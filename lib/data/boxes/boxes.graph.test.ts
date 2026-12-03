import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createBoxes } from "@/lib/api/create-box"
import { moveBoxes } from "@/lib/api/move-box"
import { getOwnedBoxIdSet } from "@/lib/api/validate-box-ownership"
import { validateBoxesBelongToUser, validateItemsBelongToUser, validateTags } from "@/lib/api/validation"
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
  createGraphBoxes,
  getGraphPickerLevel,
  graphOwnedBoxIds,
  graphOwnedItemIds,
  graphOwnedTagIds,
  moveGraphBoxes,
  updateGraphBoxIdentity,
} from "./neo4j"
import { getSupabasePickerLevel, updateSupabaseBoxIdentity } from "./supabase"

type CreateInput = Parameters<typeof createBoxes>[2]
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

describe("boxes slice: create, rename, move", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let strangerSeeded: SeededCollection
  let owner: string
  let stranger: string

  // The Supabase path runs as the signed-in owner: RLS and the real triggers apply.
  const pgClient = () => world.owner.supabase as unknown as Parameters<typeof createBoxes>[0]

  /** A box id on one side, by its (unique) name. Seeded boxes share ids; created ones do not. */
  async function boxId(side: Side, name: string): Promise<string> {
    if (side === "pg") {
      const result = await world.pg.query("SELECT id FROM public.boxes WHERE user_id = $1 AND name = $2", [owner, name])
      if (result.rows.length !== 1) throw new Error(`pg: no single box named ${name}`)
      return result.rows[0].id as string
    }
    const rows = await readRows("MATCH (:User {id: $owner})-[:OWNS]->(b:Box {name: $name}) RETURN b.id AS id", {
      owner,
      name,
    })
    if (rows.length !== 1) throw new Error(`graph: no single box named ${name}`)
    return rows[0].id as string
  }

  async function revisions(): Promise<{ pg: bigint; graph: bigint }> {
    const pg = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [owner])
    const graph = await readRows("MATCH (u:User {id: $owner}) RETURN toString(u.sharing_revision) AS r", { owner })
    return { pg: BigInt(pg.rows[0].r), graph: BigInt(graph[0].r as string) }
  }

  async function expectSameCollection() {
    const fromPg = comparableSnapshot(await snapshotPostgres(world, owner))
    const fromGraph = comparableSnapshot(await snapshotGraph(owner))
    expect(fromGraph).toEqual(fromPg)
    return fromPg as { boxes: Record<string, unknown>[] }
  }

  function boxRow(snapshot: { boxes: Record<string, unknown>[] }, name: string) {
    const row = snapshot.boxes.find((box) => box.name === name)
    if (!row) throw new Error(`no box ${name} in snapshot`)
    return row
  }

  /** Apply a write to both stores and check both changed the same way and both bumped the revision. */
  async function bothWrite(write: (side: Side) => Promise<unknown>) {
    const before = await revisions()
    const pgResult = await write("pg")
    const graphResult = await write("graph")
    expect(graphResult).toEqual(pgResult)
    const after = await revisions()
    expect(after.pg > before.pg).toBe(true)
    expect(after.graph > before.graph).toBe(true)
    return expectSameCollection()
  }

  /** Apply a write that must fail to both stores: same message, nothing changed, no revision bump on the graph. */
  async function bothReject(write: (side: Side) => Promise<unknown>): Promise<string> {
    const before = await revisions()
    const snapshotBefore = comparableSnapshot(await snapshotGraph(owner))
    const pgMessage = await failure(() => write("pg"))
    const graphMessage = await failure(() => write("graph"))
    expect(graphMessage).toBe(pgMessage)
    const after = await revisions()
    expect(after.graph).toBe(before.graph)
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(snapshotBefore)
    await expectSameCollection()
    return pgMessage
  }

  async function create(side: Side, boxes: CreateInput) {
    if (side === "pg") return (await createBoxes(pgClient(), owner, boxes)).length
    return (
      await createGraphBoxes(
        owner,
        boxes.map((box) => ({
          name: box.name.trim(),
          description: box.description?.trim() || null,
          parent_box_id: box.parent_box_id || null,
          position: box.position ?? 0,
        }))
      )
    ).length
  }

  async function move(side: Side, names: string[], targetName: string | null) {
    const ids: string[] = []
    for (const name of names) ids.push(await boxId(side, name))
    const target = targetName === null ? null : await boxId(side, targetName)
    if (side === "pg") return moveBoxes(pgClient(), owner, ids, target)
    return moveGraphBoxes(owner, ids, target)
  }

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    owner = world.owner.id
    stranger = world.users[1].id
    // Non-default root audiences, so top-level boxes inherit something other than the defaults.
    await world.pg.query(
      `UPDATE public.user_settings SET root_collection_visibility = 'public', root_wishlist_visibility = 'friends',
         root_share_financials = true WHERE user_id = $1`,
      [owner]
    )
    seeded = await seedCollection(world, owner, {
      tags: [{ name: "bx-tag" }],
      boxes: [
        {
          name: "Cards",
          items: [{ name: "bx-card", tags: ["bx-tag"] }],
          children: [
            { name: "Promos", children: [{ name: "Holo", children: [{ name: "Holo Rare" }] }] },
            { name: "Sleeves" },
          ],
        },
        { name: "Figures", children: [{ name: "Statues" }] },
        { name: "Coins" },
        { name: "Archive", description: "old" },
      ],
    })
    // Narrower branches: Figures (and through the clamp trigger, Statues) and Coins.
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = 'friends', wishlist_visibility = 'private', share_financials = false WHERE id = $1",
      [seeded.boxIds.Figures]
    )
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = 'private', wishlist_visibility = 'private' WHERE id = $1",
      [seeded.boxIds.Coins]
    )
    strangerSeeded = await seedCollection(world, stranger, { boxes: [{ name: "Not yours" }] })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world?.cleanup()
  })

  it("starts from the same collection on both stores", async () => {
    const snapshot = await expectSameCollection()
    expect(boxRow(snapshot, "Statues").collection_visibility).toBe("friends")
    expect(boxRow(snapshot, "Statues").wishlist_visibility).toBe("private")
  })

  it("reads the picker levels the same way", async () => {
    const levels: (string | null)[] = [
      null,
      seeded.boxIds.Cards,
      seeded.boxIds.Promos,
      seeded.boxIds.Coins,
      strangerSeeded.boxIds["Not yours"],
      randomUUID(),
    ]
    for (const id of levels) {
      const fromPg = await getSupabasePickerLevel(world.owner.supabase, owner, id)
      const fromGraph = await getGraphPickerLevel(owner, id)
      expect(fromGraph).toEqual(fromPg)
    }
    const top = await getGraphPickerLevel(owner, null)
    expect(top.currentBox).toBeNull()
    expect(top.childBoxes.map((box) => box.name)).toEqual(["Cards", "Figures", "Coins", "Archive"])
    const cards = await getGraphPickerLevel(owner, seeded.boxIds.Cards)
    expect(cards.currentBox?.name).toBe("Cards")
    expect(cards.childBoxes.map((box) => box.name)).toEqual(["Promos", "Sleeves"])
    const foreign = await getGraphPickerLevel(owner, strangerSeeded.boxIds["Not yours"])
    expect(foreign).toEqual({ currentBox: null, childBoxes: [] })
  })

  it("answers the ownership helpers the same way", async () => {
    const boxIds = [seeded.boxIds.Cards, seeded.boxIds.Coins, strangerSeeded.boxIds["Not yours"], randomUUID()]
    const owned = [seeded.boxIds.Cards, seeded.boxIds.Coins].sort()
    const sorted = (set: Set<string>) => Array.from(set).sort()
    expect(sorted(await graphOwnedBoxIds(owner, boxIds))).toEqual(owned)
    expect(sorted(await validateBoxesBelongToUser(pgClient(), owner, boxIds))).toEqual(owned)
    expect(sorted(await getOwnedBoxIdSet(pgClient(), owner, boxIds))).toEqual(owned)
    const itemIds = [seeded.itemIds["bx-card"], randomUUID()]
    expect(sorted(await graphOwnedItemIds(owner, itemIds))).toEqual(
      sorted(await validateItemsBelongToUser(pgClient(), owner, itemIds))
    )
    expect(sorted(await graphOwnedItemIds(stranger, itemIds))).toEqual([])
    const tagIds = [seeded.tagIds["bx-tag"], randomUUID()]
    expect(sorted(await graphOwnedTagIds(owner, tagIds))).toEqual(sorted(await validateTags(pgClient(), owner, tagIds)))
    expect(sorted(await graphOwnedTagIds(stranger, tagIds))).toEqual([])
  })

  it("creates a top-level box with the root audiences", async () => {
    const snapshot = await bothWrite((side) =>
      create(side, [{ name: "  New Root  ", description: " top ", position: 7 }])
    )
    const row = boxRow(snapshot, "New Root")
    expect(row).toMatchObject({ parent: null, description: "top", position: 7 })
    expect(row).toMatchObject({
      collection_visibility: "public",
      wishlist_visibility: "friends",
      share_financials: true,
    })
  })

  it("creates a nested box with its parent's audiences", async () => {
    const snapshot = await bothWrite(async (side) =>
      create(side, [{ name: "Figure Child", parent_box_id: await boxId(side, "Figures") }])
    )
    expect(boxRow(snapshot, "Figure Child")).toMatchObject({
      parent: "Figures",
      collection_visibility: "friends",
      wishlist_visibility: "private",
      share_financials: false,
      position: 0,
      description: null,
    })
  })

  it("creates a batch across parents in one call", async () => {
    const snapshot = await bothWrite(async (side) =>
      create(side, [
        { name: "Batch A", parent_box_id: await boxId(side, "Cards"), position: 2 },
        { name: "Batch B" },
        { name: "Batch C", parent_box_id: await boxId(side, "Coins"), description: "coins" },
      ])
    )
    expect(boxRow(snapshot, "Batch A")).toMatchObject({ parent: "Cards", collection_visibility: "public" })
    expect(boxRow(snapshot, "Batch B")).toMatchObject({ parent: null, collection_visibility: "public" })
    expect(boxRow(snapshot, "Batch C")).toMatchObject({ parent: "Coins", collection_visibility: "private" })
  })

  it("rejects a batch that names the same parent twice on both stores (existing Supabase behaviour)", async () => {
    const message = await bothReject(async (side) =>
      create(side, [
        { name: "Dup A", parent_box_id: await boxId(side, "Cards") },
        { name: "Dup B", parent_box_id: await boxId(side, "Cards") },
      ])
    )
    expect(message).toBe("Some parent boxes not found or do not belong to user")
  })

  it("rejects a parent owned by someone else", async () => {
    const message = await bothReject((side) =>
      create(side, [{ name: "Stolen", parent_box_id: strangerSeeded.boxIds["Not yours"] }])
    )
    expect(message).toBe("Some parent boxes not found or do not belong to user")
  })

  it("renames and redescribes a box", async () => {
    await bothWrite(async (side) => {
      const id = await boxId(side, "Archive")
      if (side === "pg")
        return updateSupabaseBoxIdentity(world.owner.supabase, owner, id, { name: "Archive Two", description: "older" })
      await updateGraphBoxIdentity(owner, id, { name: "Archive Two", description: "older" })
    })
    const snapshot = await bothWrite(async (side) => {
      const id = await boxId(side, "Archive Two")
      if (side === "pg")
        return updateSupabaseBoxIdentity(world.owner.supabase, owner, id, { name: "Archive Two", description: null })
      await updateGraphBoxIdentity(owner, id, { name: "Archive Two", description: null })
    })
    expect(boxRow(snapshot, "Archive Two").description).toBeNull()
  })

  it("leaves another user's box alone on rename", async () => {
    const target = strangerSeeded.boxIds["Not yours"]
    const before = await revisions()
    await updateSupabaseBoxIdentity(world.owner.supabase, owner, target, { name: "Hijacked", description: null })
    expect(await updateGraphBoxIdentity(owner, target, { name: "Hijacked", description: null })).toBe(false)
    expect((await revisions()).graph).toBe(before.graph)
    expect(comparableSnapshot(await snapshotGraph(stranger))).toEqual(
      comparableSnapshot(await snapshotPostgres(world, stranger))
    )
    await expectSameCollection()
  })

  it("moves a box to the top level", async () => {
    const snapshot = await bothWrite((side) => move(side, ["Promos"], null))
    expect(boxRow(snapshot, "Promos")).toMatchObject({ parent: null, collection_visibility: "public" })
    expect(boxRow(snapshot, "Holo")).toMatchObject({ parent: "Promos" })
  })

  it("moves a box under a sibling", async () => {
    const snapshot = await bothWrite((side) => move(side, ["Sleeves"], "Batch A"))
    expect(boxRow(snapshot, "Sleeves")).toMatchObject({ parent: "Batch A" })
  })

  it("moves across branches and narrows the moved subtree", async () => {
    const snapshot = await bothWrite((side) => move(side, ["Holo"], "Statues"))
    expect(boxRow(snapshot, "Holo")).toMatchObject({
      parent: "Statues",
      collection_visibility: "friends",
      wishlist_visibility: "private",
    })
    expect(boxRow(snapshot, "Holo Rare")).toMatchObject({
      parent: "Holo",
      collection_visibility: "friends",
      wishlist_visibility: "private",
    })
    // share_financials is not an audience: a reparent leaves it alone.
    expect(boxRow(snapshot, "Holo").share_financials).toBe(true)
  })

  it("moves several boxes at once, including a box together with its own child", async () => {
    const snapshot = await bothWrite((side) => move(side, ["Cards", "Batch A", "Archive Two"], "Coins"))
    for (const name of ["Cards", "Batch A", "Archive Two"]) {
      expect(boxRow(snapshot, name)).toMatchObject({
        parent: "Coins",
        collection_visibility: "private",
        wishlist_visibility: "private",
      })
    }
    expect(boxRow(snapshot, "Sleeves")).toMatchObject({ parent: "Batch A", collection_visibility: "private" })
  })

  it("moves back to a wider container without widening", async () => {
    const snapshot = await bothWrite((side) => move(side, ["Cards"], null))
    expect(boxRow(snapshot, "Cards")).toMatchObject({ parent: null, collection_visibility: "private" })
  })

  it("rejects moving a box into itself", async () => {
    const message = await bothReject((side) => move(side, ["Coins", "Figures"], "Coins"))
    expect(message).toBe("A box cannot be moved into itself")
  })

  it("rejects moving a box into its descendant", async () => {
    const pgFigures = await boxId("pg", "Figures")
    const message = await bothReject((side) => move(side, ["Coins", "Figures"], "Holo Rare"))
    expect(message).toBe(`Cannot move box ${pgFigures} into its own descendant`)
  })

  it("rejects moving into another user's box", async () => {
    const message = await bothReject(async (side) => {
      const id = await boxId(side, "Coins")
      if (side === "pg") return moveBoxes(pgClient(), owner, [id], strangerSeeded.boxIds["Not yours"])
      return moveGraphBoxes(owner, [id], strangerSeeded.boxIds["Not yours"])
    })
    expect(message.length).toBeGreaterThan(0)
  })

  it("rejects moving a box that does not exist or is someone else's", async () => {
    for (const foreign of [randomUUID(), strangerSeeded.boxIds["Not yours"]]) {
      const message = await bothReject(async (side) => {
        const id = await boxId(side, "Coins")
        if (side === "pg") return moveBoxes(pgClient(), owner, [id, foreign], null)
        return moveGraphBoxes(owner, [id, foreign], null)
      })
      expect(message).toBe("Some boxes not found or do not belong to user")
    }
  })
})

describe("boxes slice: an owner who cannot publish", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let owner: string
  const pgClient = () => world.owner.supabase as unknown as Parameters<typeof createBoxes>[0]

  beforeAll(async () => {
    world = await createParityWorld({ users: 1 })
    owner = world.owner.id
    await world.pg.query(
      "UPDATE public.user_settings SET root_collection_visibility = 'friends', root_wishlist_visibility = 'friends' WHERE user_id = $1",
      [owner]
    )
    seeded = await seedCollection(world, owner, { boxes: [{ name: "Shared" }, { name: "Hidden" }] })
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = 'private', wishlist_visibility = 'private' WHERE id = $1",
      [seeded.boxIds.Hidden]
    )
    await world.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [owner])
    await world.syncGraph()
  })

  afterAll(async () => {
    await world?.cleanup()
  })

  async function same(pg: () => Promise<unknown>, graph: () => Promise<unknown>): Promise<string> {
    const pgMessage = await failure(pg)
    const graphMessage = await failure(graph)
    expect(graphMessage).toBe(pgMessage)
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(
      comparableSnapshot(await snapshotPostgres(world, owner))
    )
    return pgMessage
  }

  it("rejects a top-level box that would inherit a non-private root", async () => {
    const message = await same(
      () => createBoxes(pgClient(), owner, [{ name: "New" }]),
      () => createGraphBoxes(owner, [{ name: "New", description: null, parent_box_id: null, position: 0 }])
    )
    expect(message).toBe("publication unavailable")
  })

  it("still creates a box inside a private one", async () => {
    await createBoxes(pgClient(), owner, [{ name: "Inside", parent_box_id: seeded.boxIds.Hidden }])
    await createGraphBoxes(owner, [
      { name: "Inside", description: null, parent_box_id: seeded.boxIds.Hidden.toUpperCase(), position: 0 },
    ])
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(
      comparableSnapshot(await snapshotPostgres(world, owner))
    )
  })

  it("rejects renaming a non-private box", async () => {
    const identity = { name: "Shared Two", description: null }
    const message = await same(
      () => updateSupabaseBoxIdentity(world.owner.supabase, owner, seeded.boxIds.Shared, identity),
      () => updateGraphBoxIdentity(owner, seeded.boxIds.Shared, identity)
    )
    expect(message).toBe("publication unavailable")
  })

  it("rejects a move that leaves a box non-private", async () => {
    const message = await same(
      () => moveBoxes(pgClient(), owner, [seeded.boxIds.Shared], null),
      () => moveGraphBoxes(owner, [seeded.boxIds.Shared], null)
    )
    expect(message).toBe("publication unavailable")
  })

  it("allows a move that clamps a box to private", async () => {
    await moveBoxes(pgClient(), owner, [seeded.boxIds.Shared], seeded.boxIds.Hidden)
    await moveGraphBoxes(owner, [seeded.boxIds.Shared.toUpperCase()], seeded.boxIds.Hidden)
    const snapshot = comparableSnapshot(await snapshotPostgres(world, owner)) as { boxes: Record<string, unknown>[] }
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(snapshot)
    expect(snapshot.boxes.find((box) => box.name === "Shared")).toMatchObject({
      parent: "Hidden",
      collection_visibility: "private",
    })
  })
})
