import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld } from "@/lib/graph/testing/world"
import { createGraphRootBoxes } from "./neo4j"
import { createSupabaseRootBoxes } from "./supabase"

describe("example slice: root boxes", () => {
  let world: ParityWorld

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    await seedCollection(world, world.owner.id, {
      boxes: [{ name: "Cards", children: [{ name: "Promos" }] }, { name: "Figures" }, { name: "Coins" }],
    })
    await seedCollection(world, world.users[1].id, { boxes: [{ name: "Someone else" }] })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("returns the same rows from both backends", async () => {
    const fromSupabase = await createSupabaseRootBoxes(world.owner.supabase).listRootBoxes(world.owner.id)
    const fromGraph = await createGraphRootBoxes().listRootBoxes(world.owner.id)
    expect(fromSupabase.map((box) => box.name)).toEqual(["Cards", "Figures", "Coins"])
    expect(fromGraph).toEqual(fromSupabase)
  })

  it("never returns another user's boxes", async () => {
    const names = (await createGraphRootBoxes().listRootBoxes(world.users[1].id)).map((box) => box.name)
    expect(names).toEqual(["Someone else"])
  })
})
