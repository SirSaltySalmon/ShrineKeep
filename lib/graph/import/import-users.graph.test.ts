import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { readRows } from "../tx"
import {
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type ParityWorld,
  type SeededCollection,
} from "../testing/world"

describe("Postgres to Neo4j import", () => {
  let world: ParityWorld
  let seeded: SeededCollection

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    const [owner, friend] = world.users
    seeded = await seedCollection(world, owner.id, {
      tags: [{ name: "rare", color: "red" }, { name: "sealed" }],
      boxes: [
        {
          name: "Cards",
          description: "Trading cards",
          items: [
            {
              name: "Charizard",
              current_value: 420.5,
              acquisition_price: 100,
              acquisition_date: "2024-02-29",
              tags: ["rare", "sealed"],
              values: [
                { value: 300, recorded_at: "2025-01-01T00:00:00.123456Z" },
                { value: 420.5, recorded_at: "2026-06-01T12:30:00Z" },
              ],
              photos: 2,
            },
            { name: "Wanted card", is_wishlist: true, expected_price: 50 },
          ],
          children: [{ name: "Promos", children: [{ name: "2026 Promos", items: [{ name: "Pikachu promo" }] }] }],
        },
        { name: "Figures" },
      ],
      rootItems: [
        { name: "Loose coin", current_value: 3 },
        { name: "Unplaced wish", is_wishlist: true },
      ],
    })
    await world.pg.query(
      "UPDATE public.user_settings SET root_collection_visibility = 'public', root_wishlist_visibility = 'friends' WHERE user_id = $1",
      [owner.id]
    )
    await world.pg.query("UPDATE public.boxes SET collection_visibility = 'friends' WHERE id = $1", [
      seeded.boxIds.Cards,
    ])
    const [low, high] = [owner.id, friend.id].sort()
    await world.pg.query(
      "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $1, 'accepted', timezone('utc', now()))",
      [low, high]
    )
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("copies every owned row in the shape PostgREST returns it", async () => {
    const [owner] = world.users
    const fromPostgres = await snapshotPostgres(world, owner.id)
    const fromGraph = await snapshotGraph(owner.id)
    expect(fromPostgres.boxes).toHaveLength(4)
    expect(fromPostgres.items).toHaveLength(5)
    expect(fromGraph).toEqual(fromPostgres)
  })

  it("turns foreign keys into relationships", async () => {
    const [owner, friend] = world.users
    const ancestors = await readRows(
      "MATCH (:Box {id: $id})-[:CHILD_OF]->+(ancestor:Box) RETURN ancestor.name AS name ORDER BY name",
      { id: seeded.boxIds["2026 Promos"] }
    )
    expect(ancestors.map((row) => row.name)).toEqual(["Cards", "Promos"])
    const roots = await readRows("MATCH (:User {id: $id})-[:ROOT_BOX]->(b:Box) RETURN b.name AS name ORDER BY name", {
      id: owner.id,
    })
    expect(roots.map((row) => row.name)).toEqual(["Cards", "Figures"])
    const rootItems = await readRows("MATCH (:User {id: $id})-[:ROOT_ITEM]->(i:Item) RETURN i.name AS name", {
      id: owner.id,
    })
    expect(rootItems.map((row) => row.name)).toEqual(["Loose coin"])
    const wishlist = await readRows("MATCH (i:Item {id: $id})-[:WISHLIST_FOR]->(b:Box) RETURN b.name AS name", {
      id: seeded.itemIds["Wanted card"],
    })
    expect(wishlist.map((row) => row.name)).toEqual(["Cards"])
    const friends = await readRows("MATCH (:User {id: $id})-[:FRIENDS_WITH]-(other:User) RETURN other.id AS id", {
      id: owner.id,
    })
    expect(friends.map((row) => row.id)).toEqual([friend.id])
  })

  it("is repeatable: a second import replaces, never duplicates", async () => {
    const [owner] = world.users
    await world.syncGraph()
    expect(await snapshotGraph(owner.id)).toEqual(await snapshotPostgres(world, owner.id))
  })
})
