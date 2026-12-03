import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { writeRows } from "@/lib/graph/tx"
import { createGraphSubtree } from "./neo4j"
import { findGraphReferencedStoragePaths } from "./photo-references"
import { createSupabaseSubtree, type SubtreeSupabase } from "./supabase"
import type { SubtreeResult } from "./types"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

type Row = Record<string, unknown>

const byId = (a: Row, b: Row) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)

/**
 * Both backends order by position only, so rows with equal positions (items in
 * different boxes) have no defined order: compare by id, and embedded arrays sorted.
 */
function canonical(result: SubtreeResult) {
  return {
    boxes: [...result.boxes].sort(byId),
    items: [...result.items]
      .map((item) => ({
        ...item,
        photos: [...((item.photos as Row[]) ?? [])].sort(byId),
        item_tags: [...((item.item_tags as { tag: Row }[]) ?? [])].sort((a, b) => byId(a.tag, b.tag)),
      }))
      .sort(byId),
  }
}

/** Positions must be non-decreasing in both outputs, as `ORDER BY position` promises. */
function expectPositionOrder(rows: Row[]) {
  const positions = rows.map((row) => row.position as number)
  expect(positions).toEqual([...positions].sort((a, b) => a - b))
}

describe("box subtree reads: Neo4j matches Supabase", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let theirs: SeededCollection

  const supabase = () => createSupabaseSubtree(world.owner.supabase as unknown as SubtreeSupabase)
  const graph = createGraphSubtree()

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    seeded = await seedCollection(world, world.owner.id, {
      tags: [{ name: "Rare" }, { name: "Mint", color: "green" }],
      boxes: [
        {
          name: "L1",
          items: [
            {
              name: "L1 card",
              current_value: 4.5,
              acquisition_date: "2025-05-06",
              tags: ["Rare", "Mint"],
              photos: 2,
              values: [
                { value: 2.25, recorded_at: "2026-01-01T10:00:00.123456Z" },
                { value: 4.5, recorded_at: "2026-02-01T00:00:00Z" },
              ],
            },
            { name: "L1 wish", is_wishlist: true, expected_price: 9 },
          ],
          children: [
            {
              name: "L2",
              items: [{ name: "L2 coin", photos: 1 }],
              children: [
                {
                  name: "L3",
                  children: [
                    {
                      name: "L4",
                      items: [
                        { name: "L4 pin", tags: ["Mint"], values: [{ value: 1, recorded_at: "2026-03-03T03:03:03Z" }] },
                      ],
                      children: [
                        {
                          name: "L5",
                          items: [{ name: "L5 stamp" }, { name: "L5 extra" }, { name: "L5 wish", is_wishlist: true }],
                        },
                      ],
                    },
                  ],
                },
                { name: "L3b", items: [{ name: "L3b token" }] },
              ],
            },
          ],
        },
        {
          name: "Other",
          items: [{ name: "Other figure", photos: 1 }],
          children: [{ name: "Other child", items: [{ name: "Other child item" }] }],
        },
        { name: "Untouched", items: [{ name: "Untouched item" }] },
      ],
      rootItems: [{ name: "Loose" }],
    })
    theirs = await seedCollection(world, world.users[1].id, {
      boxes: [{ name: "Theirs", items: [{ name: "Their item" }], children: [{ name: "Their child" }] }],
    })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  const cases: [string, () => string[]][] = [
    ["a deep tree", () => [seeded.boxIds.L1]],
    ["a mid-level root", () => [seeded.boxIds.L3]],
    ["several roots, overlapping", () => [seeded.boxIds.L2, seeded.boxIds.Other, seeded.boxIds.L4, seeded.boxIds.L2]],
    ["ids the user does not own", () => [theirs.boxIds.Theirs, randomUUID()]],
    ["own and foreign ids mixed", () => [seeded.boxIds.Other, theirs.boxIds.Theirs]],
  ]

  for (const [label, ids] of cases) {
    it(`loadSubtree: ${label}`, async () => {
      const fromSupabase = await supabase().loadSubtree(world.owner.id, ids())
      const fromGraph = await graph.loadSubtree(world.owner.id, ids())
      expectPositionOrder(fromGraph.boxes)
      expectPositionOrder(fromGraph.items)
      expect(canonical(fromGraph)).toEqual(canonical(fromSupabase))
    })

    it(`countCollectionItems: ${label}`, async () => {
      const fromSupabase = await supabase().countCollectionItems(world.owner.id, ids())
      const fromGraph = await graph.countCollectionItems(world.owner.id, ids())
      expect(fromGraph).toBe(fromSupabase)
    })
  }

  it("covers what it claims", async () => {
    const deep = await graph.loadSubtree(world.owner.id, [seeded.boxIds.L1])
    expect(deep.boxes.map((box) => box.name).sort()).toEqual(["L1", "L2", "L3", "L3b", "L4", "L5"])
    expect(deep.items.map((item) => item.name).sort()).toEqual([
      "L1 card",
      "L2 coin",
      "L3b token",
      "L4 pin",
      "L5 extra",
      "L5 stamp",
    ])
    const card = deep.items.find((item) => item.name === "L1 card")!
    expect(card.value_history).toEqual([
      { value: 2.25, recorded_at: "2026-01-01T10:00:00.123456+00:00" },
      { value: 4.5, recorded_at: "2026-02-01T00:00:00+00:00" },
    ])
    expect(await graph.countCollectionItems(world.owner.id, [seeded.boxIds.L1])).toBe(6)
    expect(await graph.loadSubtree(world.owner.id, [theirs.boxIds.Theirs])).toEqual({ boxes: [], items: [] })
  })

  it("findGraphReferencedStoragePaths only sees the user's own photos", async () => {
    const own = `${world.owner.id}/items/${seeded.itemIds["L2 coin"]}-0.jpg`
    const foreign = `${world.users[1].id}/items/x.jpg`
    // A foreign user's photo with the owner's path must not count as a reference.
    await writeRows(
      `MATCH (:User {id: $other})-[:OWNS]->(i:Item {id: $itemId})
       CREATE (i)-[:HAS_PHOTO]->(:Photo {id: randomUUID(), url: 'x', storage_path: $path, is_thumbnail: false})`,
      { other: world.users[1].id, itemId: theirs.itemIds["Their item"], path: `${world.owner.id}/items/ghost.jpg` }
    )
    const found = await findGraphReferencedStoragePaths(world.owner.id, [
      own,
      foreign,
      `${world.owner.id}/items/ghost.jpg`,
    ])
    expect(Array.from(found)).toEqual([own])
  })
})
