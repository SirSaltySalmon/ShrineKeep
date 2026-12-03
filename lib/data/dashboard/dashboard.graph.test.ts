import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { loadDashboardRootData } from "@/lib/services/dashboard/load-dashboard-root"
import { readRows } from "@/lib/graph/tx"
import { createGraphDashboard, GRAPH_BOX_TREE_QUERY, ilikeContainsPattern } from "./neo4j"
import { createSupabaseDashboard, loadSupabaseBoxTree } from "./supabase"
import type { ItemRow } from "./types"

type Row = Record<string, unknown>

function byId(a: Row, b: Row): number {
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

/** Embedded arrays have no guaranteed order on either backend. */
function sortEmbeds(items: ItemRow[]): Row[] {
  return items.map((item) => {
    const out: Row = { ...item }
    if (Array.isArray(item.photos)) out.photos = (item.photos as Row[]).slice().sort(byId)
    if (Array.isArray(item.item_tags)) {
      out.item_tags = (item.item_tags as { tag: Row }[]).slice().sort((a, b) => byId(a.tag, b.tag))
    }
    if (Array.isArray(item.tags)) out.tags = (item.tags as Row[]).slice().sort(byId)
    return out
  })
}

describe("dashboard browse slice: neo4j matches supabase", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let stranger: SeededCollection
  const graph = createGraphDashboard()
  const supabaseFor = (world: ParityWorld) => createSupabaseDashboard(world.owner.supabase)

  beforeAll(async () => {
    // users[2] owns nothing.
    world = await createParityWorld({ users: 3 })
    seeded = await seedCollection(world, world.owner.id, {
      tags: [
        { name: "Rare", color: "red" },
        { name: "Graded", color: "blue" },
        { name: "Unused", color: "green" },
      ],
      boxes: [
        {
          name: "Cards",
          description: "Trading cards",
          items: [
            { name: "Pikachu", description: "yellow mouse", current_value: 12.5, tags: ["Rare", "Graded"], photos: 2 },
            { name: "Charizard", description: "fire dragon", acquisition_date: "2024-02-03", acquisition_price: 40 },
            { name: "Mewtwo wish", is_wishlist: true, expected_price: 99, tags: ["Rare"], photos: 1 },
            { name: "Mew wish", is_wishlist: true },
            { name: "50% off promo_card", description: "literal wildcards" },
          ],
          children: [
            {
              name: "Promos",
              items: [{ name: "Promo Pikachu", tags: ["Graded"] }],
              children: [{ name: "Jumbo", children: [{ name: "Deep", items: [{ name: "Deep item" }] }] }],
            },
            { name: "Sleeves" },
          ],
        },
        { name: "Figures" },
        { name: "Coins", children: [{ name: "Euro" }, { name: "Dollar" }] },
      ],
      rootItems: [
        { name: "Loose Ring", description: "gold", tags: ["Rare"], photos: 1, current_value: 300 },
        { name: "Loose Watch" },
        { name: "Dream Car", is_wishlist: true },
      ],
    })
    stranger = await seedCollection(world, world.users[1].id, {
      tags: [{ name: "Theirs" }],
      boxes: [
        {
          name: "Stranger Box",
          items: [
            { name: "Stranger Item", tags: ["Theirs"] },
            { name: "Stranger wish", is_wishlist: true },
          ],
          children: [{ name: "Stranger Child" }],
        },
      ],
      rootItems: [{ name: "Stranger Loose" }],
    })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("root load: boxes, items with embeds, tags, descendant and child counts", async () => {
    const fromSupabase = await supabaseFor(world).loadRoot(world.owner.id)
    const fromGraph = await graph.loadRoot(world.owner.id)
    expect(fromSupabase.boxes.map((box) => box.name)).toEqual(["Cards", "Figures", "Coins"])
    expect(fromSupabase.items.map((item) => item.name)).toEqual(["Loose Ring", "Loose Watch"])
    expect(fromGraph.boxes).toEqual(fromSupabase.boxes)
    expect(sortEmbeds(fromGraph.items)).toEqual(sortEmbeds(fromSupabase.items))
    expect((fromGraph.tags as unknown as Row[]).slice().sort(byId)).toEqual(
      (fromSupabase.tags as unknown as Row[]).slice().sort(byId)
    )
    expect(fromGraph.descendantCounts).toEqual(fromSupabase.descendantCounts)
    expect(fromGraph.childBoxCounts).toEqual(fromSupabase.childBoxCounts)
    expect(fromGraph.descendantCounts[seeded.boxIds.Cards]).toBe(4)
    expect(fromGraph.descendantCounts[seeded.boxIds.Figures]).toBe(0)
    expect(fromGraph.childBoxCounts).toEqual({
      root: 3,
      [seeded.boxIds.Cards]: 2,
      [seeded.boxIds.Promos]: 1,
      [seeded.boxIds.Jumbo]: 1,
      [seeded.boxIds.Coins]: 2,
    })
  })

  it("server render (loadDashboardRootData) gives the same props in both modes", async () => {
    const previous = process.env.DATA_BACKEND
    try {
      process.env.DATA_BACKEND = "supabase"
      const fromSupabase = await loadDashboardRootData(world.owner.supabase as never, world.owner.id)
      process.env.DATA_BACKEND = "neo4j"
      const fromGraph = await loadDashboardRootData(world.owner.supabase as never, world.owner.id)
      expect(fromGraph.initialBoxes).toEqual(fromSupabase.initialBoxes)
      expect(sortEmbeds(fromGraph.initialItems as unknown as ItemRow[])).toEqual(
        sortEmbeds(fromSupabase.initialItems as unknown as ItemRow[])
      )
      expect(fromGraph.initialTags).toEqual(fromSupabase.initialTags)
      expect(fromGraph.descendantCounts).toEqual(fromSupabase.descendantCounts)
      expect(fromGraph.childBoxCounts).toEqual(fromSupabase.childBoxCounts)
      expect(fromGraph.loadFailed).toBe(false)
      expect(fromSupabase.loadFailed).toBe(false)
      expect(fromGraph.boxTree?.boxes).toEqual(fromSupabase.boxTree?.boxes)
      expect(fromGraph.boxTree?.boxes).toHaveLength(Object.keys(seeded.boxIds).length)
    } finally {
      if (previous === undefined) delete process.env.DATA_BACKEND
      else process.env.DATA_BACKEND = previous
    }
  })

  it("folder boxes at the root, nested, and in an empty box", async () => {
    for (const parent of [null, "Cards", "Promos", "Jumbo", "Coins", "Figures"]) {
      const parentId = parent ? seeded.boxIds[parent] : null
      const fromSupabase = await supabaseFor(world).listFolderBoxes(world.owner.id, parentId)
      const fromGraph = await graph.listFolderBoxes(world.owner.id, parentId)
      expect(fromGraph, `folder ${parent}`).toEqual(fromSupabase)
    }
    const cards = await graph.listFolderBoxes(world.owner.id, seeded.boxIds.Cards)
    expect(cards.boxes.map((box) => box.name)).toEqual(["Promos", "Sleeves"])
    expect((await graph.listFolderBoxes(world.owner.id, seeded.boxIds.Figures)).boxes).toEqual([])
  })

  it("folder items with and without a search term", async () => {
    const cases: [string | null, string][] = [
      [null, ""],
      [null, "ring"],
      [null, "GOLD"],
      ["Cards", ""],
      ["Cards", "char"],
      ["Cards", "DRAGON"],
      ["Cards", "pik_chu"],
      ["Cards", "50%"],
      ["Cards", "promo_card"],
      ["Cards", "nothing matches this"],
      ["Promos", ""],
      ["Deep", ""],
      ["Figures", ""],
    ]
    for (const [box, search] of cases) {
      const boxId = box ? seeded.boxIds[box] : null
      const fromSupabase = await supabaseFor(world).listFolderItems(world.owner.id, boxId, search)
      const fromGraph = await graph.listFolderItems(world.owner.id, boxId, search)
      expect(sortEmbeds(fromGraph), `${box} / ${search}`).toEqual(sortEmbeds(fromSupabase))
    }
    const cards = await graph.listFolderItems(world.owner.id, seeded.boxIds.Cards, "")
    expect(cards.map((item) => item.name)).toEqual(["Pikachu", "Charizard", "50% off promo_card"])
    expect((await graph.listFolderItems(world.owner.id, seeded.boxIds.Cards, "char")).map((i) => i.name)).toEqual([
      "Charizard",
    ])
  })

  it("wishlist items targeting a box, and none for a box without any", async () => {
    for (const box of ["Cards", "Promos", "Figures"]) {
      const fromSupabase = await supabaseFor(world).listWishlistForBox(world.owner.id, seeded.boxIds[box])
      const fromGraph = await graph.listWishlistForBox(world.owner.id, seeded.boxIds[box])
      expect(sortEmbeds(fromGraph), box).toEqual(sortEmbeds(fromSupabase))
    }
    const cards = await graph.listWishlistForBox(world.owner.id, seeded.boxIds.Cards)
    expect(cards.map((item) => item.name).sort()).toEqual(["Mew wish", "Mewtwo wish"])
  })

  it("tags", async () => {
    const fromSupabase = await supabaseFor(world).listTags(world.owner.id)
    const fromGraph = await graph.listTags(world.owner.id)
    expect((fromGraph as unknown as Row[]).slice().sort(byId)).toEqual(
      (fromSupabase as unknown as Row[]).slice().sort(byId)
    )
    expect(fromGraph.map((tag) => tag.name).sort()).toEqual(["Graded", "Rare", "Unused"])
  })

  it("breadcrumb path at every depth, root first, from one traversal", async () => {
    for (const box of ["Cards", "Promos", "Jumbo", "Deep", "Euro"]) {
      const fromSupabase = await supabaseFor(world).getBoxPath(world.owner.id, seeded.boxIds[box])
      const fromGraph = await graph.getBoxPath(world.owner.id, seeded.boxIds[box])
      expect(fromGraph, box).toEqual(fromSupabase)
    }
    const deep = await graph.getBoxPath(world.owner.id, seeded.boxIds.Deep)
    expect(deep.map((box) => box.name)).toEqual(["Cards", "Promos", "Jumbo", "Deep"])
    expect(deep.map((box) => box.parent_box_id)).toEqual([
      null,
      seeded.boxIds.Cards,
      seeded.boxIds.Promos,
      seeded.boxIds.Jumbo,
    ])
  })

  it("never returns another user's boxes, items or path (ownership is the query's job)", async () => {
    const theirBox = stranger.boxIds["Stranger Box"]
    const owner = world.owner.id
    const ownCounts = await graph.listFolderBoxes(owner, null)

    const folder = await graph.listFolderBoxes(owner, theirBox)
    expect(folder.boxes).toEqual([])
    expect(folder.descendantCounts).toEqual(ownCounts.descendantCounts)
    expect(folder.descendantCounts[theirBox]).toBeUndefined()
    expect(await graph.listFolderItems(owner, theirBox, "")).toEqual([])
    expect(await graph.listFolderItems(owner, theirBox, "Stranger")).toEqual([])
    expect(await graph.listWishlistForBox(owner, theirBox)).toEqual([])
    expect(await graph.getBoxPath(owner, theirBox)).toEqual([])
    expect(await graph.getBoxPath(owner, stranger.boxIds["Stranger Child"])).toEqual([])

    // Same answers as RLS gives the signed-in owner.
    expect(await supabaseFor(world).listFolderItems(owner, theirBox, "")).toEqual([])
    expect(await supabaseFor(world).getBoxPath(owner, theirBox)).toEqual([])

    // And the other way round: the stranger cannot reach the owner's data by id.
    const other = world.users[1].id
    expect((await graph.listFolderBoxes(other, seeded.boxIds.Cards)).boxes).toEqual([])
    expect(await graph.listFolderItems(other, seeded.boxIds.Cards, "")).toEqual([])
    expect(await graph.listWishlistForBox(other, seeded.boxIds.Cards)).toEqual([])
    expect(await graph.getBoxPath(other, seeded.boxIds.Deep)).toEqual([])
    const theirRoot = await graph.loadRoot(other)
    expect(theirRoot.boxes.map((box) => box.name)).toEqual(["Stranger Box"])
    expect(theirRoot.items.map((item) => item.name)).toEqual(["Stranger Loose"])
    expect(theirRoot.tags.map((tag) => tag.name)).toEqual(["Theirs"])
  })

  it("box tree: the same rows on both backends, in folder order, the owner's only", async () => {
    const fromSupabase = await supabaseFor(world).loadBoxTree(world.owner.id, null)
    const fromGraph = await graph.loadBoxTree(world.owner.id, null)
    expect(fromSupabase.status).toBe("ok")
    expect(fromGraph.status).toBe("ok")
    if (fromSupabase.status !== "ok" || fromGraph.status !== "ok") return
    expect(fromGraph.boxes).toEqual(fromSupabase.boxes)
    expect(fromGraph.boxes).toHaveLength(Object.keys(seeded.boxIds).length)
    const ids = new Set(fromGraph.boxes.map((box) => box.id))
    expect(ids.has(stranger.boxIds["Stranger Box"])).toBe(false)
    expect(ids.has(stranger.boxIds["Stranger Child"])).toBe(false)
    // Each folder of the tree is the folder read's list.
    for (const parent of [null, "Cards", "Promos", "Coins"]) {
      const parentId = parent ? seeded.boxIds[parent] : null
      const folder = await graph.listFolderBoxes(world.owner.id, parentId)
      expect(
        fromGraph.boxes.filter((box) => (box.parent_box_id ?? null) === parentId).map((box) => box.id),
        `folder ${parent}`
      ).toEqual(folder.boxes.map((box) => box.id))
    }
    expect(fromGraph.revision).toMatch(/^\d+$/)
    expect(fromSupabase.revision).toMatch(/^\d+$/)
  })

  it("box tree: the SQL function, the two-step read and the graph give the same rows in the same order", async () => {
    const supabase = world.owner.supabase
    const viaFunction = await loadSupabaseBoxTree(supabase, world.owner.id)
    const inTwoSteps = await loadSupabaseBoxTree(supabase, world.owner.id, null, undefined, { rpc: false })
    const fromGraph = await graph.loadBoxTree(world.owner.id, null)
    if (viaFunction.status !== "ok" || inTwoSteps.status !== "ok" || fromGraph.status !== "ok") {
      throw new Error("expected three trees")
    }
    // Row for row, column for column: the function prints a box exactly as `select *` does.
    expect(viaFunction.boxes).toEqual(inTwoSteps.boxes)
    expect(viaFunction.revision).toBe(inTwoSteps.revision)
    expect(fromGraph.boxes).toEqual(viaFunction.boxes)
    expect(viaFunction.boxes).toHaveLength(Object.keys(seeded.boxIds).length)

    // The function is really the one answering: asked directly, it gives the same tree.
    const direct = await supabase.rpc("dashboard_box_tree", {})
    expect(direct.error).toBeNull()
    expect((direct.data as { boxes: unknown[] }).boxes).toEqual(viaFunction.boxes)
    expect((direct.data as { revision: string }).revision).toBe(viaFunction.revision)
  })

  it("box tree: the SQL function serves only the caller, and refuses a caller with no user", async () => {
    // Whatever id the app passes, the function reads the session's owner.
    const theirs = await supabaseFor(world).loadBoxTree(world.users[1].id, null)
    const mine = await supabaseFor(world).loadBoxTree(world.owner.id, null)
    expect(theirs).toEqual(mine)
    const strangers = await world.users[1].supabase.rpc("dashboard_box_tree", {})
    expect(((strangers.data as { boxes: { name: string }[] }).boxes ?? []).map((box) => box.name).sort()).toEqual([
      "Stranger Box",
      "Stranger Child",
    ])
    const refused = await world.service.rpc("dashboard_box_tree", {})
    expect(refused.error?.code).toBe("28000")
    // The app then reads in two steps, filtered by the id it was given.
    const asService = await loadSupabaseBoxTree(world.service, world.owner.id)
    expect(asService.status === "ok" && asService.boxes).toEqual(mine.status === "ok" && mine.boxes)
  })

  it("box tree: the SQL function and the two-step read agree on unchanged and too large", async () => {
    const supabase = world.owner.supabase
    const first = await loadSupabaseBoxTree(supabase, world.owner.id)
    if (first.status !== "ok" || !first.revision) throw new Error("expected a tree with a revision")
    const older = String(Number(first.revision) - 1)
    for (const options of [{}, { rpc: false }]) {
      expect(await loadSupabaseBoxTree(supabase, world.owner.id, first.revision, undefined, options)).toEqual({
        status: "unchanged",
      })
      expect((await loadSupabaseBoxTree(supabase, world.owner.id, older, undefined, options)).status).toBe("ok")
      const count = Object.keys(seeded.boxIds).length
      expect(await loadSupabaseBoxTree(supabase, world.owner.id, null, count - 1, options)).toEqual({
        status: "too-large",
      })
      expect((await loadSupabaseBoxTree(supabase, world.owner.id, null, count, options)).status).toBe("ok")
    }
  })

  it("box tree: unchanged on the current revision, read again on an older one", async () => {
    for (const store of [graph, supabaseFor(world)]) {
      const first = await store.loadBoxTree(world.owner.id, null)
      if (first.status !== "ok" || !first.revision) throw new Error("expected a tree with a revision")
      expect(await store.loadBoxTree(world.owner.id, first.revision)).toEqual({ status: "unchanged" })
      const older = String(Number(first.revision) - 1)
      expect((await store.loadBoxTree(world.owner.id, older)).status).toBe("ok")
    }
  })

  it("box tree: too large past the cap, after counting only", async () => {
    const rows = await readRows(GRAPH_BOX_TREE_QUERY, { userId: world.owner.id, have: null, maxBoxes: 3 })
    expect(rows).toHaveLength(1)
    expect(rows[0].b).toBeNull()
    expect(Number(rows[0].total)).toBe(Object.keys(seeded.boxIds).length)
    expect(await loadSupabaseBoxTree(world.owner.supabase, world.owner.id, null, 3)).toEqual({ status: "too-large" })
  })

  it("box tree: another owner gets only their boxes, one with none an empty tree, a missing user an error", async () => {
    const theirs = await graph.loadBoxTree(world.users[1].id, null)
    expect(theirs.status === "ok" && theirs.boxes.map((box) => box.name).sort()).toEqual([
      "Stranger Box",
      "Stranger Child",
    ])
    const empty = await graph.loadBoxTree(world.users[2].id, null)
    expect(empty).toMatchObject({ status: "ok", boxes: [] })
    expect(await createSupabaseDashboard(world.users[2].supabase).loadBoxTree(world.users[2].id, null)).toMatchObject({
      status: "ok",
      boxes: [],
    })
    await expect(graph.loadBoxTree(randomUUID(), null)).rejects.toThrow()
  })

  it("a non-existent id returns nothing", async () => {
    const missing = randomUUID()
    expect((await graph.listFolderBoxes(world.owner.id, missing)).boxes).toEqual([])
    expect(await graph.listFolderItems(world.owner.id, missing, "")).toEqual([])
    expect(await graph.listWishlistForBox(world.owner.id, missing)).toEqual([])
    expect(await graph.getBoxPath(world.owner.id, missing)).toEqual([])
    const nobody = await graph.loadRoot(randomUUID())
    expect(nobody).toEqual({ boxes: [], items: [], tags: [], descendantCounts: {}, childBoxCounts: { root: 0 } })
  })
})

describe("ilikeContainsPattern", () => {
  it("translates ILIKE wildcards and escapes regex syntax", () => {
    expect(ilikeContainsPattern("abc")).toBe("(?siu).*abc.*")
    expect(ilikeContainsPattern("a%b_c")).toBe("(?siu).*a.*b.c.*")
    expect(ilikeContainsPattern("(.*)")).toBe("(?siu).*\\(\\..*\\).*")
    expect(ilikeContainsPattern("a\\%b")).toBe("(?siu).*a%b.*")
  })
})
