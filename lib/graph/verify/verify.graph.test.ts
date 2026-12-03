import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getGraphDatabase, getGraphDriver } from "../driver"
import { LOCAL_STACK } from "../testing/env"
import { decideImport, graphImportChecks } from "../import/guard"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "../testing/world"
import { graphReader, snapshotGraphSocial, snapshotPostgresSocial } from "./snapshot"
import { formatVerifyReport, verifyGraphAgainstPostgres } from "./verify"

describe("graph:verify", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let ids: string[]

  const verify = () =>
    verifyGraphAgainstPostgres({ pg: world.pg, read: graphReader(getGraphDriver(), getGraphDatabase()), userIds: ids })

  beforeAll(async () => {
    world = await createParityWorld({ users: 3 })
    ids = world.users.map((user) => user.id)
    const [a, b, c] = ids
    seeded = await seedCollection(world, a, {
      tags: [{ name: "rare", color: "red" }],
      boxes: [
        {
          name: "Cards",
          items: [
            {
              name: "Charizard",
              current_value: 420.5,
              acquisition_date: "2024-02-29",
              tags: ["rare"],
              values: [{ value: 300, recorded_at: "2025-01-01T00:00:00.123456Z" }],
              photos: 2,
            },
            { name: "Wanted card", is_wishlist: true, expected_price: 50 },
          ],
          children: [{ name: "Promos" }],
        },
      ],
      rootItems: [{ name: "Loose coin", current_value: 3 }],
    })
    await seedCollection(world, b, { boxes: [{ name: "Figures", items: [{ name: "Robot" }] }] })
    const [low, high] = [a, b].sort()
    await world.pg.query(
      "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $1, 'accepted', timezone('utc', now()))",
      [low, high]
    )
    const [low2, high2] = [a, c].sort()
    await world.pg.query(
      "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status) VALUES ($1, $2, $3, 'pending')",
      [low2, high2, c]
    )
    await world.pg.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2)", [b, c])
    await world.pg.query(
      "INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id) VALUES ($1, $2, 'request', $3)",
      [a, c, randomUUID()]
    )
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("reads the social rows the same way from both stores", async () => {
    const [a, b, c] = ids
    for (const id of [a, b, c]) {
      const fromPostgres = await snapshotPostgresSocial(world.pg, id)
      const fromGraph = await snapshotGraphSocial(graphReader(getGraphDriver(), getGraphDatabase()), id)
      expect(fromGraph).toEqual(fromPostgres)
    }
    const social = await snapshotPostgresSocial(world.pg, a)
    expect(social.friendships.map((row) => row.status).sort()).toEqual(["accepted", "pending"])
    expect(social.notifications).toHaveLength(1)
  })

  it("reports equality after a sync", async () => {
    const report = await verify()
    expect(report.userMismatches).toEqual([])
    expect(report.counts.filter((row) => row.postgres !== row.graph)).toEqual([])
    expect(report.usersChecked).toBe(3)
    const counts = Object.fromEntries(report.counts.map((row) => [row.name, row.postgres]))
    expect(counts["users / User"]).toBe(3)
    expect(counts["boxes / Box"]).toBe(3)
    expect(counts["items / Item"]).toBe(4)
    expect(counts["photos / Photo"]).toBe(2)
    expect(counts["social_friendships accepted / FRIENDS_WITH"]).toBe(1)
    expect(counts["social_friendships pending / REQUESTED"]).toBe(1)
    expect(counts["user_blocks / BLOCKS"]).toBe(1)
    expect(counts["social_notifications / Notification"]).toBe(1)
    // seedCollection writes owner-prefixed paths with no asset: the GC can only find these by path.
    expect(report.info.postgresPhotosWithPathButNoAsset).toBe(2)
    expect(report.info.graphPhotosWithPathButNoAsset).toBe(2)
    expect(report.ok).toBe(true)
    const text = formatVerifyReport(report).join("\n")
    expect(text).toContain("VERIFY OK")
    // Counts only: no names, ids or other row contents.
    expect(text).not.toContain("Charizard")
    ids.forEach((id) => expect(text).not.toContain(id))
  })

  it("reports a content mismatch after a graph edit, with the section but not the content", async () => {
    const [a] = ids
    const driver = getGraphDriver()
    const database = getGraphDatabase()
    await driver.executeQuery(
      "MATCH (:User {id: $userId})-[:OWNS]->(b:Box {id: $boxId}) SET b.name = 'Renamed in the graph'",
      { userId: a, boxId: seeded.boxIds.Promos },
      { database }
    )
    try {
      const report = await verify()
      expect(report.ok).toBe(false)
      expect(report.userMismatches).toEqual([{ userId: a, sections: ["boxes"] }])
      const text = formatVerifyReport(report).join("\n")
      expect(text).toContain("boxes: 1 user(s)")
      expect(text).not.toContain("Renamed in the graph")
      expect(text).not.toContain(a)
      expect(formatVerifyReport(report, { showUserIds: true }).join("\n")).toContain(a)
    } finally {
      await world.syncGraph()
    }
  })

  it("reports social mismatches: a lost friendship and a changed notification", async () => {
    const [a, b, c] = ids
    const driver = getGraphDriver()
    const database = getGraphDatabase()
    await driver.executeQuery(
      "MATCH (:User {id: $a})-[r:FRIENDS_WITH]-(:User {id: $b}) DELETE r",
      { a, b },
      { database }
    )
    await driver.executeQuery(
      "MATCH (n:Notification)-[:TO]->(:User {id: $a}) SET n.read_at = datetime()",
      { a },
      { database }
    )
    try {
      const report = await verify()
      expect(report.ok).toBe(false)
      const friendships = report.counts.find((row) => row.name === "social_friendships accepted / FRIENDS_WITH")
      expect(friendships).toEqual({ name: "social_friendships accepted / FRIENDS_WITH", postgres: 1, graph: 0 })
      const byUser = Object.fromEntries(report.userMismatches.map((mismatch) => [mismatch.userId, mismatch.sections]))
      expect(byUser[a]).toEqual(["friendships", "notifications"])
      expect(byUser[b]).toEqual(["friendships"])
      expect(byUser[c]).toBeUndefined()
    } finally {
      await world.syncGraph()
    }
    expect((await verify()).ok).toBe(true)
  })

  it("reports a user missing from the graph", async () => {
    const [, , c] = ids
    const driver = getGraphDriver()
    await driver.executeQuery("MATCH (u:User {id: $c}) DETACH DELETE u", { c }, { database: getGraphDatabase() })
    try {
      const report = await verify()
      expect(report.ok).toBe(false)
      expect(report.counts.find((row) => row.name === "users / User")).toMatchObject({ postgres: 3, graph: 2 })
      expect(report.userMismatches.find((mismatch) => mismatch.userId === c)).toEqual({
        userId: c,
        sections: ["missing_in_graph"],
      })
    } finally {
      await world.syncGraph()
    }
  })

  it("refuses a Postgres session that is not in UTC", async () => {
    const london = new pg.Pool({ connectionString: LOCAL_STACK.pgUrl, max: 1, options: "-c TimeZone=Europe/London" })
    try {
      await expect(
        verifyGraphAgainstPostgres({
          pg: london,
          read: graphReader(getGraphDriver(), getGraphDatabase()),
          userIds: ids,
        })
      ).rejects.toThrow(/UTC/)
    } finally {
      await london.end()
    }
  })

  it("the import guard reads the real graph: a full import into this non-empty graph is refused", async () => {
    // The marker check is the real one (read-only); the shared graph is never wiped or marked here.
    const decision = await decideImport(
      { scoped: false, wipeAll: false },
      graphImportChecks(getGraphDriver(), getGraphDatabase())
    )
    expect(decision.action).toBe("refuse")
    const real = graphImportChecks(getGraphDriver(), getGraphDatabase())
    expect(await real.graphIsEmpty()).toBe(false)
    const injected = await decideImport(
      { scoped: true, wipeAll: false },
      { hasCutoverMarker: async () => true, graphIsEmpty: real.graphIsEmpty }
    )
    expect(injected).toMatchObject({ action: "refuse" })
  })
})
