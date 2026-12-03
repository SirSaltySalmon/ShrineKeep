import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import {
  createParityWorld,
  seedCollection,
  type BoxSpec,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import {
  countCollectionItemsInBoxSubtrees,
  expandBoxRefsToTrees,
  expandItemRefsToCreateInputs,
  type CopyPasteTarget,
} from "@/lib/api/copy-expand"
import { ensureDemoTagIds } from "@/lib/demo/ensure-demo-tags"
import { DEMO_TAG_SPECS } from "@/lib/demo/demo-seed-data"
import { readRows } from "@/lib/graph/tx"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

/** A chain of nested boxes `Deep 1` > `Deep 2` > ... with one item each. */
function chain(depth: number, level = 1): BoxSpec {
  return {
    name: `Deep ${level}`,
    items: [
      {
        name: `Deep item ${level}`,
        current_value: level,
        values: [{ value: level, recorded_at: "2026-03-01T00:00:00Z" }],
      },
    ],
    children: level < depth ? [chain(depth, level + 1)] : [],
  }
}

let world: ParityWorld
let seeded: SeededCollection
let foreign: SeededCollection
let owner: string
type Client = ParityWorld["owner"]["supabase"]
let client: Client

beforeAll(async () => {
  world = await createParityWorld({ users: 2 })
  owner = world.owner.id
  client = world.owner.supabase
  seeded = await seedCollection(world, owner, {
    tags: [
      { name: "Rare", color: "red" },
      { name: "Mint", color: "green" },
    ],
    boxes: [
      {
        name: "Shelf",
        description: "Top shelf",
        items: [
          {
            name: "Card A",
            description: "first",
            current_value: 12.5,
            acquisition_price: 10,
            acquisition_date: "2025-12-24",
            tags: ["Rare", "Mint"],
            photos: 2,
            values: [
              { value: 10, recorded_at: "2026-01-01T00:00:00Z" },
              { value: 12.5, recorded_at: "2026-02-01T10:30:00.123456Z" },
            ],
          },
          { name: "Card B", current_value: 3 },
          { name: "Wish on shelf", is_wishlist: true, expected_price: 40, tags: ["Rare"], photos: 1 },
        ],
        children: [
          {
            name: "Binder",
            items: [
              { name: "Binder card", current_value: 1, photos: 1 },
              { name: "Wish in binder", is_wishlist: true, expected_price: 5 },
            ],
            children: [{ name: "Sleeve", items: [{ name: "Sleeve card", tags: ["Mint"] }] }],
          },
          { name: "Empty pocket" },
        ],
      },
      { name: "Vault", items: [{ name: "Vault coin", current_value: 99, acquisition_price: 50 }] },
      chain(9),
    ],
    rootItems: [
      { name: "Loose item", current_value: 7, acquisition_price: 6, tags: ["Rare"] },
      { name: "Loose wish", is_wishlist: true, expected_price: 15, photos: 1 },
    ],
  })
  // Positions out of insertion order, so ordering comes from `position`.
  await world.pg.query("UPDATE public.items SET position = 5 WHERE id = $1", [seeded.itemIds["Card A"]])
  // One photo that references a registered media asset.
  const assetPath = `${owner}/items/asset-${randomUUID()}.jpg`
  const asset = await world.pg.query(
    `INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state)
     VALUES ($1, 'item-photos', $2, 'image/jpeg', 10, 'ready') RETURNING id`,
    [owner, assetPath]
  )
  await world.pg.query(
    `INSERT INTO public.photos (item_id, url, storage_path, asset_id, is_thumbnail) VALUES ($1, $2, $3, $4, false)`,
    [seeded.itemIds["Card B"], `https://example.invalid/${assetPath}`, assetPath, asset.rows[0].id]
  )
  foreign = await seedCollection(world, world.users[1].id, {
    tags: [{ name: "Theirs" }],
    boxes: [
      { name: "Their box", items: [{ name: "Their item", current_value: 2 }], children: [{ name: "Their child" }] },
    ],
  })
  await world.syncGraph()
})

afterAll(async () => {
  if (!world) return
  // world.cleanup() deletes media_assets before the photos that reference them.
  await world.pg.query(
    "DELETE FROM public.photos p USING public.media_assets a WHERE p.asset_id = a.id AND a.owner_id = $1",
    [owner]
  )
  await world.cleanup()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/** Embedded arrays (photos, tag ids) have no guaranteed order on either backend. */
function canonical(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, field) => {
      if (Array.isArray(field) && (key === "photos" || key === "tag_ids")) {
        return field.slice().sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
      }
      return field
    })
  )
}

async function bothBackends<T>(run: () => Promise<T>): Promise<{ supabase: unknown; neo4j: unknown }> {
  const settle = async () => {
    try {
      return { ok: canonical(await run()) }
    } catch (error) {
      return { error: (error as { message?: string }).message, code: (error as { code?: string }).code ?? null }
    }
  }
  vi.stubEnv("DATA_BACKEND", "supabase")
  const supabase = await settle()
  vi.stubEnv("DATA_BACKEND", "neo4j")
  const neo4j = await settle()
  vi.unstubAllEnvs()
  return { supabase, neo4j }
}

async function expectParity<T>(run: () => Promise<T>): Promise<unknown> {
  const result = await bothBackends(run)
  expect(result.neo4j).toEqual(result.supabase)
  return result.supabase
}

describe("expandItemRefsToCreateInputs parity", () => {
  const targets: [string, () => CopyPasteTarget][] = [
    ["collection root", () => ({ boxId: null, isWishlist: false })],
    ["collection box", () => ({ boxId: seeded.boxIds["Vault"], isWishlist: false })],
    ["wishlist box", () => ({ boxId: seeded.boxIds["Binder"], isWishlist: true })],
    [
      "dashboard box keeping kinds",
      () => ({ boxId: seeded.boxIds["Vault"], isWishlist: false, preserveItemKindsInBox: true }),
    ],
  ]
  for (const [label, target] of targets) {
    it(`matches for a ${label} target`, async () => {
      const ids = ["Card A", "Wish on shelf", "Loose item", "Card B", "Loose wish", "Card A"].map(
        (name) => seeded.itemIds[name]
      )
      const result = (await expectParity(() => expandItemRefsToCreateInputs(client, owner, ids, target()))) as {
        ok: unknown[]
      }
      expect(result.ok).toHaveLength(5)
    })
  }

  it("rejects collection items on the wishlist page the same way", async () => {
    const result = await expectParity(() =>
      expandItemRefsToCreateInputs(client, owner, [seeded.itemIds["Loose wish"], seeded.itemIds["Card B"]], {
        boxId: null,
        isWishlist: true,
      })
    )
    expect(result).toMatchObject({ error: "Only wishlist items can be pasted on the wishlist page" })
  })

  it("reports another user's item, an unknown id and a malformed id the same way", async () => {
    const theirs = await expectParity(() =>
      expandItemRefsToCreateInputs(client, owner, [seeded.itemIds["Card B"], foreign.itemIds["Their item"]], {
        boxId: null,
        isWishlist: false,
      })
    )
    expect(theirs).toMatchObject({ error: "Some source items could not be found" })
    await expectParity(() =>
      expandItemRefsToCreateInputs(client, owner, [randomUUID()], { boxId: null, isWishlist: false })
    )
    const malformed = await expectParity(() =>
      expandItemRefsToCreateInputs(client, owner, ["not-a-uuid"], { boxId: null, isWishlist: false })
    )
    expect(malformed).toMatchObject({ error: 'invalid input syntax for type uuid: "not-a-uuid"', code: "22P02" })
  })
})

describe("expandBoxRefsToTrees parity", () => {
  it("matches for a nested tree with collection and wishlist items, photos, tags and history", async () => {
    const result = (await expectParity(() => expandBoxRefsToTrees(client, owner, [seeded.boxIds["Shelf"]]))) as {
      ok: { children: unknown[]; items: unknown[]; wishlistItems: unknown[] }[]
    }
    expect(result.ok).toHaveLength(1)
    expect(result.ok[0].items).toHaveLength(2)
    expect(result.ok[0].wishlistItems).toHaveLength(1)
    expect(result.ok[0].children).toHaveLength(2)
  })

  it("matches for several roots, one inside another, and a deep tree", async () => {
    await expectParity(() =>
      expandBoxRefsToTrees(client, owner, [
        seeded.boxIds["Deep 1"],
        seeded.boxIds["Vault"],
        seeded.boxIds["Binder"],
        seeded.boxIds["Shelf"],
        seeded.boxIds["Vault"],
      ])
    )
  })

  it("matches when the root is a leaf deep in the tree", async () => {
    await expectParity(() => expandBoxRefsToTrees(client, owner, [seeded.boxIds["Deep 9"]]))
  })

  it("reports another user's box, an unknown id and a malformed id the same way", async () => {
    const theirs = await expectParity(() =>
      expandBoxRefsToTrees(client, owner, [seeded.boxIds["Vault"], foreign.boxIds["Their box"]])
    )
    expect(theirs).toMatchObject({ error: "Some source boxes could not be found" })
    await expectParity(() => expandBoxRefsToTrees(client, owner, [randomUUID()]))
    const malformed = await expectParity(() => expandBoxRefsToTrees(client, owner, ["nope"]))
    expect(malformed).toMatchObject({ error: 'invalid input syntax for type uuid: "nope"', code: "22P02" })
  })

  it("returns nothing for no roots", async () => {
    expect(await expectParity(() => expandBoxRefsToTrees(client, owner, []))).toEqual({ ok: [] })
  })
})

describe("countCollectionItemsInBoxSubtrees parity", () => {
  it("counts collection items only, across several and deep roots", async () => {
    expect(
      await expectParity(() => countCollectionItemsInBoxSubtrees(client, owner, [seeded.boxIds["Shelf"]]))
    ).toEqual({
      ok: 4,
    })
    expect(
      await expectParity(() =>
        countCollectionItemsInBoxSubtrees(client, owner, [
          seeded.boxIds["Shelf"],
          seeded.boxIds["Binder"],
          seeded.boxIds["Deep 1"],
        ])
      )
    ).toEqual({ ok: 13 })
    expect(
      await expectParity(() => countCollectionItemsInBoxSubtrees(client, owner, [seeded.boxIds["Empty pocket"]]))
    ).toEqual({
      ok: 0,
    })
  })

  it("counts nothing under another user's box or an unknown id, and rejects a malformed id", async () => {
    expect(
      await expectParity(() =>
        countCollectionItemsInBoxSubtrees(client, owner, [foreign.boxIds["Their box"], randomUUID()])
      )
    ).toEqual({ ok: 0 })
    expect(await expectParity(() => countCollectionItemsInBoxSubtrees(client, owner, ["bad-id"]))).toMatchObject({
      code: "22P02",
    })
  })
})

describe("ensureDemoTagIds parity", () => {
  async function graphTags(userId: string): Promise<{ name: string; color: string }[]> {
    const rows = await readRows(
      "MATCH (:User {id: $userId})-[:OWNS]->(t:Tag) RETURN t.name AS name, t.color AS color ORDER BY name",
      { userId }
    )
    return rows as unknown as { name: string; color: string }[]
  }

  it("creates the missing demo tags once per name and keeps existing ones", async () => {
    const tagWorld = await createParityWorld({ users: 2 })
    try {
      const [sqlUser, graphUser] = tagWorld.users
      // One demo name already exists with another colour.
      for (const user of tagWorld.users) {
        await tagWorld.pg.query("INSERT INTO public.tags (user_id, name, color) VALUES ($1, 'Rare', 'blue')", [user.id])
      }
      await tagWorld.syncGraph()
      const [before] = await readRows("MATCH (u:User {id: $id}) RETURN toString(u.sharing_revision) AS r", {
        id: graphUser.id,
      })

      vi.stubEnv("DATA_BACKEND", "supabase")
      const fromSql = await ensureDemoTagIds(sqlUser.supabase as never, sqlUser.id)
      vi.stubEnv("DATA_BACKEND", "neo4j")
      const fromGraph = await ensureDemoTagIds(graphUser.supabase as never, graphUser.id)
      const again = await ensureDemoTagIds(graphUser.supabase as never, graphUser.id)
      vi.unstubAllEnvs()

      expect(Array.from(fromGraph.keys())).toEqual(Array.from(fromSql.keys()))
      expect(Array.from(fromGraph.keys())).toEqual(DEMO_TAG_SPECS.map((spec) => spec.name))
      expect(Array.from(again.entries())).toEqual(Array.from(fromGraph.entries()))
      const sqlTags = await tagWorld.pg.query("SELECT name, color FROM public.tags WHERE user_id = $1 ORDER BY name", [
        sqlUser.id,
      ])
      expect(await graphTags(graphUser.id)).toEqual(sqlTags.rows)
      const [after] = await readRows("MATCH (u:User {id: $id}) RETURN toString(u.sharing_revision) AS r", {
        id: graphUser.id,
      })
      expect(BigInt(after.r as string)).toBe(BigInt(before.r as string) + BigInt(1))
    } finally {
      await tagWorld.cleanup()
    }
  })
})
