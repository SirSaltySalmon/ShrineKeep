import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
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
  loadBoxStatsSeries,
  loadStatsSnapshot,
  ROOT_STATS_SCOPE,
  type BoxStatsScope,
} from "@/lib/services/boxes/load-box-stats"
import { indexStatsSnapshot, snapshotScopeStats, STATS_SNAPSHOT_ROOT } from "@/lib/stats/stats-snapshot"
import { loadBoxSparklines } from "@/lib/services/boxes/load-box-sparklines"
import type { BoxStatsSeries } from "@/lib/stats/box-stats-series"
import { addGraphValuePoint, deleteGraphValuePoint, listGraphValueHistory, updateGraphValuePointDate } from "./neo4j"
import {
  addSupabaseValuePoint,
  deleteSupabaseValuePoint,
  listSupabaseValueHistory,
  updateSupabaseValuePointDate,
} from "./supabase"
import { toStoredValue, type ValueHistoryRow } from "./types"

type Supabase = Parameters<typeof loadBoxStatsSeries>[0]
type Side = "pg" | "graph"

const TODAY = "2026-11-30"

/** Values chosen so the floating-point sums depend on the order items are added in. */
function ownerSpec() {
  return {
    boxes: [
      {
        name: "Shelf",
        items: [
          {
            name: "Shelf coin",
            current_value: 0.1,
            acquisition_price: 0.7,
            acquisition_date: "2025-05-01",
            values: [
              { value: 0.3, recorded_at: "2026-01-10T10:00:00Z" },
              // Two points at the same instant: the later id wins on both backends.
              { value: 0.6, recorded_at: "2026-02-01T08:30:00.123456Z" },
              { value: 0.2, recorded_at: "2026-02-01T08:30:00.123456Z" },
            ],
          },
          { name: "Shelf stamp", current_value: 1.1, acquisition_price: 0.1, acquisition_date: "2025-05-01" },
          { name: "Shelf wish", is_wishlist: true, expected_price: 99, current_value: 50 },
        ],
        children: [
          {
            name: "Drawer",
            items: [
              {
                name: "Drawer ring",
                current_value: 0.7,
                acquisition_price: 0.2,
                acquisition_date: "2025-05-01",
                values: [
                  { value: 0.1, recorded_at: "2026-01-10T23:59:59.999Z" },
                  { value: 0.4, recorded_at: "2026-03-05T00:00:00Z" },
                ],
              },
            ],
            children: [
              {
                name: "Tin",
                children: [
                  {
                    name: "Pouch",
                    items: [
                      {
                        name: "Pouch pin",
                        current_value: 0.3,
                        acquisition_price: 0.3,
                        acquisition_date: "2024-12-31",
                        values: [{ value: 0.9, recorded_at: "2025-12-31T12:00:00Z" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { name: "Side", items: [{ name: "Side card", current_value: 0.2, acquisition_price: 0.4 }] },
        ],
      },
      { name: "Empty" },
      {
        name: "Cabinet",
        items: [
          { name: "Cabinet vase", current_value: 12.34, values: [{ value: 10, recorded_at: "2026-04-01T00:00:00Z" }] },
          { name: "Cabinet bowl" },
        ],
      },
    ],
    rootItems: [
      {
        name: "Loose watch",
        current_value: 0.3,
        acquisition_price: 0.6,
        acquisition_date: "2026-01-10",
        values: [{ value: 0.5, recorded_at: "2026-02-01T00:00:00Z" }],
      },
      { name: "Loose wish", is_wishlist: true, current_value: 7 },
    ],
  }
}

function sortedEntries(series: Map<string, BoxStatsSeries>): [string, BoxStatsSeries][] {
  return Array.from(series.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

describe("stats slice: owner stats and value history", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  let strangerSeeded: SeededCollection
  let owner: string
  let stranger: string

  const pgClient = () => world.owner.supabase as unknown as Supabase

  async function onBackend<T>(backend: "supabase" | "neo4j", work: () => Promise<T>): Promise<T> {
    vi.stubEnv("DATA_BACKEND", backend)
    try {
      return await work()
    } finally {
      vi.unstubAllEnvs()
    }
  }

  /** Both backends' result for the same scope; asserts they are identical. */
  async function bothStats(scope: BoxStatsScope): Promise<[string, BoxStatsSeries][]> {
    const pg = await onBackend("supabase", () => loadBoxStatsSeries(pgClient(), owner, scope, { today: TODAY }))
    const graph = await onBackend("neo4j", () => loadBoxStatsSeries(pgClient(), owner, scope, { today: TODAY }))
    // Same keys in the same insertion order, and exactly the same numbers (no tolerance).
    expect(Array.from(graph.keys())).toEqual(Array.from(pg.keys()))
    expect(sortedEntries(graph)).toEqual(sortedEntries(pg))
    return sortedEntries(pg)
  }

  async function revisions(userId: string): Promise<{ pg: bigint; graph: bigint }> {
    const pg = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [userId])
    const graph = await readRows("MATCH (u:User {id: $userId}) RETURN toString(u.sharing_revision) AS r", { userId })
    return { pg: BigInt(pg.rows[0].r), graph: BigInt(graph[0].r as string) }
  }

  async function expectSameCollection(userId: string) {
    const fromPg = comparableSnapshot(await snapshotPostgres(world, userId))
    const fromGraph = comparableSnapshot(await snapshotGraph(userId))
    expect(fromGraph).toEqual(fromPg)
    return fromPg as { valuePoints: string[] }
  }

  /** Apply a write to both stores; both must change the same way and both bump the revision. */
  async function bothWrite(write: (side: Side) => Promise<unknown>) {
    const before = await revisions(owner)
    await write("pg")
    await write("graph")
    const after = await revisions(owner)
    expect(after.pg > before.pg).toBe(true)
    expect(after.graph > before.graph).toBe(true)
    return expectSameCollection(owner)
  }

  /** Apply a write that must change nothing: no row touched and no revision bump on either side, for either user. */
  async function bothNoop(write: (side: Side) => Promise<unknown>, expectPgError = false) {
    const before = [await revisions(owner), await revisions(stranger)]
    const snapshots = [
      comparableSnapshot(await snapshotGraph(owner)),
      comparableSnapshot(await snapshotGraph(stranger)),
    ]
    let pgError: unknown = null
    try {
      await write("pg")
    } catch (error) {
      pgError = error
    }
    expect(pgError !== null).toBe(expectPgError)
    expect(await write("graph")).toBe(false)
    expect([await revisions(owner), await revisions(stranger)]).toEqual(before)
    expect([comparableSnapshot(await snapshotGraph(owner)), comparableSnapshot(await snapshotGraph(stranger))]).toEqual(
      snapshots
    )
    await expectSameCollection(owner)
    await expectSameCollection(stranger)
  }

  async function pointIds(itemId: string): Promise<{ id: string; recorded_at: Date }[]> {
    const result = await world.pg.query(
      "SELECT id, recorded_at FROM public.value_history WHERE item_id = $1 ORDER BY recorded_at, id",
      [itemId]
    )
    return result.rows as { id: string; recorded_at: Date }[]
  }

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    owner = world.owner.id
    stranger = world.users[1].id
    seeded = await seedCollection(world, owner, ownerSpec())
    strangerSeeded = await seedCollection(world, stranger, {
      boxes: [
        {
          name: "Vault",
          items: [{ name: "Vault gem", current_value: 5, values: [{ value: 4, recorded_at: "2026-01-01T00:00:00Z" }] }],
        },
      ],
    })
    await world.syncGraph()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    await world?.cleanup()
  })

  describe("loadBoxStatsSeries parity", () => {
    it("one box with its whole subtree", async () => {
      const entries = await bothStats([seeded.boxIds.Shelf])
      expect(entries.map(([id]) => id)).toEqual([seeded.boxIds.Shelf])
      // Shelf coin, Shelf stamp, Drawer ring, Pouch pin, Side card (the wishlist item is left out).
      expect(entries[0][1].currentValue).toBeCloseTo(0.1 + 1.1 + 0.7 + 0.3 + 0.2, 10)
    })

    it("several boxes, including a box and its own descendant", async () => {
      const entries = await bothStats([
        seeded.boxIds.Drawer,
        seeded.boxIds.Shelf,
        seeded.boxIds.Cabinet,
        seeded.boxIds.Tin,
      ])
      expect(entries).toHaveLength(4)
    })

    it("a deep subtree", async () => {
      const entries = await bothStats([seeded.boxIds.Tin])
      expect(entries[0][1].currentValue).toBe(0.3)
      expect(entries[0][1].valueHistory.length).toBeGreaterThan(1)
    })

    it('the whole collection ("root")', async () => {
      const entries = await bothStats(ROOT_STATS_SCOPE)
      expect(entries.map(([id]) => id)).toEqual([ROOT_STATS_SCOPE])
    })

    it("an empty box, and items without history", async () => {
      const entries = await bothStats([seeded.boxIds.Empty, seeded.boxIds.Cabinet])
      const empty = entries.find(([id]) => id === seeded.boxIds.Empty)
      expect(empty?.[1]).toEqual({ valueHistory: [], acquisitionHistory: [], currentValue: 0, totalAcquisition: 0 })
    })

    it("leaves out another user's boxes, unknown, malformed and differently cased ids", async () => {
      const entries = await bothStats([
        strangerSeeded.boxIds.Vault,
        randomUUID(),
        "not-a-uuid",
        seeded.boxIds.Shelf.toUpperCase(),
        seeded.boxIds.Side,
        seeded.boxIds.Side,
      ])
      expect(entries.map(([id]) => id)).toEqual([seeded.boxIds.Side])
    })

    it("returns nothing for an empty list or only foreign ids", async () => {
      expect(await bothStats([])).toEqual([])
      expect(await bothStats([strangerSeeded.boxIds.Vault])).toEqual([])
    })

    it("the stranger's own root scope sees only their items", async () => {
      const pg = await onBackend("supabase", () =>
        loadBoxStatsSeries(world.users[1].supabase as unknown as Supabase, stranger, ROOT_STATS_SCOPE, { today: TODAY })
      )
      const graph = await onBackend("neo4j", () =>
        loadBoxStatsSeries(world.users[1].supabase as unknown as Supabase, stranger, ROOT_STATS_SCOPE, { today: TODAY })
      )
      expect(sortedEntries(graph)).toEqual(sortedEntries(pg))
      expect(graph.get(ROOT_STATS_SCOPE)?.currentValue).toBe(5)
    })

    it("sparklines", async () => {
      const ids = [
        seeded.boxIds.Shelf,
        seeded.boxIds.Empty,
        seeded.boxIds.Cabinet,
        seeded.boxIds.Drawer,
        strangerSeeded.boxIds.Vault,
      ]
      const pg = await onBackend("supabase", () =>
        loadBoxSparklines(pgClient(), owner, ids, { today: TODAY, maxPoints: 3 })
      )
      const graph = await onBackend("neo4j", () =>
        loadBoxSparklines(pgClient(), owner, ids, { today: TODAY, maxPoints: 3 })
      )
      expect(graph).toEqual(pg)
      expect(Object.keys(graph).sort()).toEqual(
        [seeded.boxIds.Shelf, seeded.boxIds.Empty, seeded.boxIds.Cabinet, seeded.boxIds.Drawer].sort()
      )
    })
  })

  describe("loadStatsSnapshot parity", () => {
    type Options = Parameters<typeof loadStatsSnapshot>[2]

    /** The snapshot three ways: the SQL function, paged rows folded in the app, and the graph. All must agree. */
    async function threeWays(userId: string, client: Supabase, options: Options = {}) {
      const base = { today: TODAY, ...options }
      const viaFunction = await onBackend("supabase", () => loadStatsSnapshot(client, userId, base))
      const paged = await onBackend("supabase", () => loadStatsSnapshot(client, userId, { ...base, rpc: false }))
      const graph = await onBackend("neo4j", () => loadStatsSnapshot(client, userId, base))
      // The two stores count revisions separately; everything else must be identical, cent for cent.
      const comparable = (result: Awaited<ReturnType<typeof loadStatsSnapshot>>) =>
        result.status === "ok" ? { ...result, snapshot: { ...result.snapshot, revision: null } } : result
      expect(comparable(paged)).toEqual(comparable(viaFunction))
      expect(comparable(graph)).toEqual(comparable(viaFunction))
      return { viaFunction, paged, graph }
    }

    async function snapshotOf(userId: string, client: Supabase) {
      const { viaFunction } = await threeWays(userId, client)
      if (viaFunction.status !== "ok") throw new Error(`expected a snapshot, got ${viaFunction.status}`)
      return viaFunction.snapshot
    }

    it("is the same snapshot from the SQL function, from paged rows and from the graph", async () => {
      const snapshot = await snapshotOf(owner, pgClient())
      expect(snapshot.today).toBe(TODAY)
      expect(snapshot.boxes).toHaveLength(Object.keys(seeded.boxIds).length)
      // One aggregate per box holding collection items (Shelf, Drawer, Pouch, Side, Cabinet) and one for the loose item.
      expect(Object.keys(snapshot.aggregates)).toHaveLength(6)
      // The Shelf coin has two points at the same instant (0.6 and 0.2): the one with the later id is the
      // value of that day. Ids are random, so either may win, but all three reads above agreed on which.
      const shelf = snapshot.aggregates[seeded.boxIds.Shelf]
      expect(shelf.items).toBe(2)
      expect(shelf.days[0]).toEqual(["2026-01-10", 30])
      expect(shelf.days[1][0]).toBe("2026-02-01")
      expect([30, -10]).toContain(shelf.days[1][1])
      expect(shelf.base).toBe(110)
    })

    it("gives every scope the figures the per-scope loader gives", async () => {
      const index = indexStatsSnapshot(await snapshotOf(owner, pgClient()))
      const root = await bothStats(ROOT_STATS_SCOPE)
      expect(snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)).toEqual(root[0][1])
      const ids = Object.keys(seeded.boxIds).map((name) => seeded.boxIds[name])
      const entries = await bothStats(ids)
      expect(entries).toHaveLength(ids.length)
      entries.forEach(([id, stats]) => expect(snapshotScopeStats(index, id)).toEqual(stats))
    })

    it("holds only the caller's collection", async () => {
      const snapshot = await snapshotOf(stranger, world.users[1].supabase as unknown as Supabase)
      expect(snapshot.boxes.map((box) => box.id)).toEqual([strangerSeeded.boxIds.Vault])
      expect(Object.keys(snapshot.aggregates)).toEqual([strangerSeeded.boxIds.Vault])
      expect(snapshot.aggregates[strangerSeeded.boxIds.Vault].currentValue).toBe(500)
    })

    it("treats a history that starts after today the same way everywhere", async () => {
      // Seen from before the first record of every item: each counts at its current value, then steps to its history.
      const early = await threeWays(owner, pgClient(), { today: "2025-06-01" })
      if (early.viaFunction.status !== "ok") throw new Error("expected a snapshot")
      const index = indexStatsSnapshot(early.viaFunction.snapshot)
      const root = snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)
      expect(root?.valueHistory[0].date).toBe("2025-06-01")
      expect(root?.valueHistory[0].value).toBe(root?.currentValue)
    })

    it("refuses on all three at the same row count", async () => {
      const counted = await world.pg.query(
        `SELECT (SELECT count(*) FROM public.items i WHERE i.user_id = $1 AND NOT i.is_wishlist)
              + (SELECT count(*) FROM public.value_history v JOIN public.items i ON i.id = v.item_id
                 WHERE i.user_id = $1 AND NOT i.is_wishlist) AS n`,
        [owner]
      )
      const rows = Number(counted.rows[0].n)
      const within = await threeWays(owner, pgClient(), { maxRows: rows })
      expect(within.viaFunction.status).toBe("ok")
      const over = await threeWays(owner, pgClient(), { maxRows: rows - 1 })
      expect(over.viaFunction).toEqual({ status: "too-large" })
    })

    it("answers unchanged for the current revision on each store, and reads for any other", async () => {
      const { viaFunction, graph } = await threeWays(owner, pgClient())
      if (viaFunction.status !== "ok" || graph.status !== "ok") throw new Error("expected snapshots")
      const now = await revisions(owner)
      expect(viaFunction.snapshot.revision).toBe(String(now.pg))
      expect(graph.snapshot.revision).toBe(String(now.graph))

      const pgOptions = { today: TODAY, haveRevision: String(now.pg) }
      expect(await onBackend("supabase", () => loadStatsSnapshot(pgClient(), owner, pgOptions))).toEqual({
        status: "unchanged",
      })
      expect(
        await onBackend("supabase", () => loadStatsSnapshot(pgClient(), owner, { ...pgOptions, rpc: false }))
      ).toEqual({
        status: "unchanged",
      })
      expect(
        await onBackend("neo4j", () =>
          loadStatsSnapshot(pgClient(), owner, { today: TODAY, haveRevision: String(now.graph) })
        )
      ).toEqual({ status: "unchanged" })

      const stale = { today: TODAY, haveRevision: "0" }
      expect((await onBackend("supabase", () => loadStatsSnapshot(pgClient(), owner, stale))).status).toBe("ok")
      expect((await onBackend("neo4j", () => loadStatsSnapshot(pgClient(), owner, stale))).status).toBe("ok")
    })

    it("the SQL function refuses a caller with no user", async () => {
      const { error } = await world.service.rpc("stats_snapshot", { p_today: TODAY })
      expect(error).toBeTruthy()
    })
  })

  describe("value history list parity", () => {
    const byTimeThenId = (rows: ValueHistoryRow[]) =>
      rows
        .slice()
        .sort((a, b) =>
          a.recorded_at < b.recorded_at
            ? -1
            : a.recorded_at > b.recorded_at
              ? 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0
        )

    it("returns the same rows for the owner's item", async () => {
      const itemId = seeded.itemIds["Shelf coin"]
      const pg = await listSupabaseValueHistory(world.owner.supabase, itemId)
      const graph = await listGraphValueHistory(owner, itemId)
      expect(graph).toHaveLength(3)
      // Supabase orders by recorded_at only; ties come back in either order there.
      expect(graph).toEqual(byTimeThenId(graph))
      expect(graph).toEqual(byTimeThenId(pg))
    })

    it("returns nothing for another user's item or an unknown item", async () => {
      for (const itemId of [strangerSeeded.itemIds["Vault gem"], randomUUID()]) {
        expect(await listSupabaseValueHistory(world.owner.supabase, itemId)).toEqual([])
        expect(await listGraphValueHistory(owner, itemId)).toEqual([])
      }
    })

    it("accepts an upper-case item id", async () => {
      const itemId = seeded.itemIds["Drawer ring"]
      expect(await listGraphValueHistory(owner, itemId.toUpperCase())).toEqual(
        await listGraphValueHistory(owner, itemId)
      )
    })
  })

  describe("value history write parity", () => {
    it("adds a value point with a date", async () => {
      const itemId = seeded.itemIds["Cabinet bowl"]
      const snapshot = await bothWrite(async (side) => {
        if (side === "pg")
          return addSupabaseValuePoint(world.owner.supabase, itemId, 12.345, "2026-06-01T09:15:00.000Z")
        return addGraphValuePoint(owner, itemId, toStoredValue(12.345) as number, "2026-06-01T09:15:00.000Z")
      })
      expect(snapshot.valuePoints).toContain("Cabinet bowl | 12.35 | 2026-06-01T09:15:00.000Z")
    })

    it("adds a value point dated now", async () => {
      const itemId = seeded.itemIds["Side card"]
      const before = await revisions(owner)
      const started = Date.now()
      await addSupabaseValuePoint(world.owner.supabase, itemId, 3)
      expect(await addGraphValuePoint(owner, itemId, 3, null)).toBe(true)
      const after = await revisions(owner)
      expect(after.pg > before.pg && after.graph > before.graph).toBe(true)

      const pgPoints = await pointIds(itemId)
      const graphPoints = await listGraphValueHistory(owner, itemId)
      expect(pgPoints).toHaveLength(1)
      expect(graphPoints).toHaveLength(1)
      for (const at of [pgPoints[0].recorded_at.getTime(), Date.parse(graphPoints[0].recorded_at)]) {
        expect(Math.abs(at - started)).toBeLessThan(60_000)
      }
      expect(graphPoints[0].value).toBe(3)

      // Remove them again (each side by its own id) so the stores line up for the snapshot.
      await deleteSupabaseValuePoint(world.owner.supabase, pgPoints[0].id)
      expect(await deleteGraphValuePoint(owner, graphPoints[0].id)).toBe(true)
      await expectSameCollection(owner)
    })

    it("changes a value point's date", async () => {
      const [point] = await pointIds(seeded.itemIds["Drawer ring"])
      const snapshot = await bothWrite(async (side) => {
        if (side === "pg")
          return updateSupabaseValuePointDate(world.owner.supabase, point.id, "2026-07-04T18:00:00.000Z")
        return updateGraphValuePointDate(owner, point.id, "2026-07-04T18:00:00.000Z")
      })
      expect(snapshot.valuePoints).toContain("Drawer ring | 0.1 | 2026-07-04T18:00:00.000Z")
    })

    it("deletes a value point", async () => {
      const points = await pointIds(seeded.itemIds["Shelf coin"])
      await bothWrite(async (side) => {
        if (side === "pg") return deleteSupabaseValuePoint(world.owner.supabase, points[0].id)
        return deleteGraphValuePoint(owner, points[0].id.toUpperCase())
      })
      expect(await listGraphValueHistory(owner, seeded.itemIds["Shelf coin"])).toHaveLength(points.length - 1)
    })

    it("changes nothing for another user's value point", async () => {
      const [foreign] = await pointIds(strangerSeeded.itemIds["Vault gem"])
      await bothNoop((side) =>
        side === "pg"
          ? updateSupabaseValuePointDate(world.owner.supabase, foreign.id, "2020-01-01T00:00:00.000Z")
          : updateGraphValuePointDate(owner, foreign.id, "2020-01-01T00:00:00.000Z")
      )
      await bothNoop((side) =>
        side === "pg"
          ? deleteSupabaseValuePoint(world.owner.supabase, foreign.id)
          : deleteGraphValuePoint(owner, foreign.id)
      )
    })

    it("rejects a value point for another user's item, changing nothing", async () => {
      const itemId = strangerSeeded.itemIds["Vault gem"]
      await bothNoop(
        (side) =>
          side === "pg"
            ? addSupabaseValuePoint(world.owner.supabase, itemId, 1, "2026-01-02T00:00:00.000Z")
            : addGraphValuePoint(owner, itemId, 1, "2026-01-02T00:00:00.000Z"),
        true
      )
    })

    it("changes nothing for unknown ids", async () => {
      const unknown = randomUUID()
      await bothNoop((side) =>
        side === "pg"
          ? updateSupabaseValuePointDate(world.owner.supabase, unknown, "2020-01-01T00:00:00.000Z")
          : updateGraphValuePointDate(owner, unknown, "2020-01-01T00:00:00.000Z")
      )
      await bothNoop((side) =>
        side === "pg" ? deleteSupabaseValuePoint(world.owner.supabase, unknown) : deleteGraphValuePoint(owner, unknown)
      )
      await bothNoop(
        (side) =>
          side === "pg"
            ? addSupabaseValuePoint(world.owner.supabase, unknown, 1)
            : addGraphValuePoint(owner, unknown, 1, null),
        true
      )
    })

    it("refuses a box id given as an item id", async () => {
      // A box id is not an item id: nothing is recorded on either side.
      await bothNoop(
        (side) =>
          side === "pg"
            ? addSupabaseValuePoint(world.owner.supabase, seeded.boxIds.Shelf, 1)
            : addGraphValuePoint(owner, seeded.boxIds.Shelf, 1, null),
        true
      )
    })
  })
})
