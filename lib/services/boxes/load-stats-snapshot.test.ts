import { describe, expect, it, vi } from "vitest"
import {
  indexStatsSnapshot,
  snapshotEntryCount,
  snapshotScopeStats,
  snapshotSparklines,
  STATS_SNAPSHOT_LOOSE,
  STATS_SNAPSHOT_ROOT,
  type StatsSnapshot,
  type StatsSnapshotRpcRows,
} from "@/lib/stats/stats-snapshot"
import {
  BOX,
  collectionFixture,
  FIXTURE_TODAY,
  generatedBoxId,
  generatedCollection,
  OWNER,
  STRANGER,
} from "@/lib/stats/testing/collection-fixture"
import { createFakeSupabase, type FakeSupabaseOptions, type FakeTables } from "@/lib/stats/testing/fake-supabase"
import { loadBoxSparklines } from "./load-box-sparklines"
import { loadBoxStatsSeries, loadStatsSnapshot, ROOT_STATS_SCOPE } from "./load-box-stats"

type Supabase = Parameters<typeof loadBoxStatsSeries>[0]

// The fake client has no `rpc`, so these read the way a project without the
// `stats_snapshot` function does: paged rows, folded in the app. The function
// itself is checked against this path in lib/data/stats/stats.graph.test.ts.
function client(tables: FakeTables, userId: string, options: FakeSupabaseOptions = {}) {
  const fake = createFakeSupabase(tables, { userId, ...options })
  return { supabase: fake.client as unknown as Supabase, calls: fake.calls }
}

async function snapshotOf(
  tables: FakeTables,
  userId = OWNER,
  options: FakeSupabaseOptions = {}
): Promise<StatsSnapshot> {
  const { supabase } = client(tables, userId, options)
  const result = await loadStatsSnapshot(supabase, userId, { today: FIXTURE_TODAY })
  if (result.status !== "ok") throw new Error(`expected a snapshot, got ${result.status}`)
  return result.snapshot
}

function withRevision(tables: FakeTables, revision: number): FakeTables {
  return { ...tables, users: [{ id: OWNER, sharing_revision: revision }] }
}

describe("loadStatsSnapshot", () => {
  it("holds the owner's boxes and one aggregate per box that has collection items", async () => {
    const snapshot = await snapshotOf(collectionFixture())
    expect(snapshot.today).toBe(FIXTURE_TODAY)
    expect(snapshot.boxes).toEqual([
      { id: BOX.shelf, parent_box_id: null },
      { id: BOX.drawer, parent_box_id: BOX.shelf },
      { id: BOX.tin, parent_box_id: BOX.drawer },
      { id: BOX.empty, parent_box_id: null },
      { id: BOX.plain, parent_box_id: null },
    ])
    // No aggregate for the empty box, none for the stranger's box; the loose item has its own.
    expect(Object.keys(snapshot.aggregates).sort()).toEqual(
      [STATS_SNAPSHOT_LOOSE, BOX.shelf, BOX.drawer, BOX.tin, BOX.plain].sort()
    )
    // The shelf's own item only (item 1): bought for 80, valued 80, then 90, then 100. In cents.
    expect(snapshot.aggregates[BOX.shelf]).toEqual({
      items: 1,
      currentValue: 10000,
      totalAcquisition: 8000,
      base: 0,
      days: [
        ["2026-01-10", 8000],
        ["2026-03-01", 1000],
        ["2026-06-15", 1000],
      ],
      acquisitions: [["2026-01-10", 8000]],
    })
    // An item with no history counts on every day; one with no acquisition date adds no cost point.
    expect(snapshot.aggregates[BOX.tin]).toEqual({
      items: 1,
      currentValue: 2000,
      totalAcquisition: 500,
      base: 2000,
      days: [],
      acquisitions: [],
    })
  })

  it("gives the same series as the per-scope loader for the whole collection and every box", async () => {
    const tables = collectionFixture()
    const index = indexStatsSnapshot(await snapshotOf(tables))
    const { supabase } = client(tables, OWNER)

    const root = await loadBoxStatsSeries(supabase, OWNER, ROOT_STATS_SCOPE, { today: FIXTURE_TODAY })
    expect(snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)).toEqual(root.get(ROOT_STATS_SCOPE))

    const ids = [BOX.shelf, BOX.drawer, BOX.tin, BOX.empty, BOX.plain]
    const perBox = await loadBoxStatsSeries(supabase, OWNER, ids, { today: FIXTURE_TODAY })
    for (const id of ids) {
      expect(snapshotScopeStats(index, id)).toEqual(perBox.get(id))
    }
  })

  it("matches the per-scope loader exactly on a generated collection, paging included", async () => {
    const tables = generatedCollection(7, 40, 300)
    const options = { maxRows: 50 }
    const snapshot = await snapshotOf(tables, OWNER, options)
    const index = indexStatsSnapshot(snapshot)
    const { supabase } = client(tables, OWNER, options)

    const root = await loadBoxStatsSeries(supabase, OWNER, ROOT_STATS_SCOPE, { today: FIXTURE_TODAY })
    expect(snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)).toEqual(root.get(ROOT_STATS_SCOPE))

    const ids = Array.from({ length: 40 }, (_, i) => generatedBoxId(i + 1))
    const perBox = await loadBoxStatsSeries(supabase, OWNER, ids, { today: FIXTURE_TODAY })
    expect(perBox.size).toBe(40)
    for (const id of ids) {
      // toEqual, not toBeCloseTo: both add whole cents, so the figures are identical.
      expect(snapshotScopeStats(index, id)).toEqual(perBox.get(id))
    }

    const sparklines = await loadBoxSparklines(supabase, OWNER, ids, { today: FIXTURE_TODAY })
    expect(snapshotSparklines(index, ids)).toEqual(sparklines)

    // It carries far less than it was built from: at most one row per box per day, not one per record.
    expect(snapshotEntryCount(snapshot)).toBeLessThan(tables.items.length + tables.value_history.length)
  })

  it("knows nothing of another user's box, and leaves it out of sparklines", async () => {
    const index = indexStatsSnapshot(await snapshotOf(collectionFixture()))
    expect(snapshotScopeStats(index, BOX.strangers)).toBeNull()
    expect(Object.keys(snapshotSparklines(index, [BOX.strangers, BOX.plain]))).toEqual([BOX.plain])
  })

  it("is each user's own collection", async () => {
    const snapshot = await snapshotOf(collectionFixture(), STRANGER)
    expect(snapshot.boxes.map((box) => box.id)).toEqual([BOX.strangers])
    // Item 8 claims to sit in the owner's shelf: it counts towards its owner's whole collection only.
    expect(Object.keys(snapshot.aggregates).sort()).toEqual([BOX.shelf, BOX.strangers].sort())
    const index = indexStatsSnapshot(snapshot)
    expect(snapshotScopeStats(index, BOX.shelf)).toBeNull()
    expect(snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)?.currentValue).toBe(4500)
  })

  it("computes a scope once and reuses it", async () => {
    const snapshot = await snapshotOf(collectionFixture())
    const index = indexStatsSnapshot(snapshot)
    expect(indexStatsSnapshot(snapshot)).toBe(index)
    expect(snapshotScopeStats(index, BOX.shelf)).toBe(snapshotScopeStats(index, BOX.shelf))
  })

  it("is too large past the row limit, from the item count alone when that is enough", async () => {
    const tables = generatedCollection(3, 5, 120)
    const { supabase, calls } = client(tables, OWNER, { maxRows: 50 })
    await expect(loadStatsSnapshot(supabase, OWNER, { maxRows: 100 })).resolves.toEqual({ status: "too-large" })
    // The first page reports 120 items: no second page, no value history.
    expect(calls.filter((call) => call.table === "items")).toHaveLength(1)
    expect(calls.filter((call) => call.table === "value_history")).toHaveLength(0)
  })

  it("is too large when the value history takes it past the limit", async () => {
    const tables = generatedCollection(3, 5, 120)
    const rows = tables.items.length + tables.value_history.length
    const { supabase } = client(tables, OWNER)
    await expect(loadStatsSnapshot(supabase, OWNER, { maxRows: rows - 1 })).resolves.toEqual({ status: "too-large" })
    expect((await loadStatsSnapshot(supabase, OWNER, { maxRows: rows })).status).toBe("ok")
  })

  it("throws when a read fails, rather than returning part of the collection", async () => {
    const { supabase } = client(collectionFixture(), OWNER, { failTables: ["value_history"] })
    await expect(loadStatsSnapshot(supabase, OWNER)).rejects.toBeTruthy()
  })

  it("is empty for a user with nothing", async () => {
    const snapshot = await snapshotOf({ boxes: [], items: [], value_history: [] })
    expect(snapshot).toEqual({ today: FIXTURE_TODAY, revision: null, boxes: [], aggregates: {} })
    expect(snapshotScopeStats(indexStatsSnapshot(snapshot), STATS_SNAPSHOT_ROOT)).toEqual({
      valueHistory: [],
      acquisitionHistory: [],
      currentValue: 0,
      totalAcquisition: 0,
    })
  })

  describe("revision", () => {
    it("carries the owner's revision", async () => {
      expect((await snapshotOf(withRevision(collectionFixture(), 41))).revision).toBe("41")
    })

    it("reads nothing more when the caller's revision is current", async () => {
      const { supabase, calls } = client(withRevision(collectionFixture(), 41), OWNER)
      await expect(loadStatsSnapshot(supabase, OWNER, { haveRevision: "41" })).resolves.toEqual({ status: "unchanged" })
      expect(calls.map((call) => call.table)).toEqual(["users"])
    })

    it("reads again when the revision has moved, or is not known", async () => {
      const { supabase } = client(withRevision(collectionFixture(), 42), OWNER)
      expect((await loadStatsSnapshot(supabase, OWNER, { haveRevision: "41" })).status).toBe("ok")
      const unknown = client(collectionFixture(), OWNER)
      expect((await loadStatsSnapshot(unknown.supabase, OWNER, { haveRevision: "41" })).status).toBe("ok")
    })
  })

  describe("through the stats_snapshot SQL function", () => {
    const rows: StatsSnapshotRpcRows = {
      revision: "7",
      boxes: [
        { id: BOX.drawer, parent_box_id: BOX.shelf },
        { id: BOX.shelf, parent_box_id: null },
      ],
      aggregates: {
        [BOX.shelf]: [
          1,
          10000,
          8000,
          0,
          [
            ["2026-01-10", 8000],
            ["2026-03-01", 1000],
          ],
          [["2026-01-10", 8000]],
        ],
        [BOX.drawer]: [1, 5050, 6025, 0, [["2026-02-01", 6025]], []],
        [STATS_SNAPSHOT_LOOSE]: [1, 700, 700, 700, [], []],
      },
    }

    function withRpc(answer: { data: unknown; error: unknown }, tables: FakeTables = collectionFixture()) {
      const fake = createFakeSupabase(tables, { userId: OWNER })
      const rpc = vi.fn(async () => answer)
      return { supabase: { ...fake.client, rpc } as unknown as Supabase, rpc, calls: fake.calls }
    }

    it("asks once and builds the snapshot from its answer", async () => {
      const { supabase, rpc, calls } = withRpc({ data: rows, error: null })
      const result = await loadStatsSnapshot(supabase, OWNER, { today: FIXTURE_TODAY, haveRevision: "6" })
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(rpc).toHaveBeenCalledWith("stats_snapshot", {
        p_today: FIXTURE_TODAY,
        p_max_rows: 1_000_000,
        p_have_revision: "6",
      })
      expect(calls).toHaveLength(0)
      if (result.status !== "ok") throw new Error("expected a snapshot")
      expect(result.snapshot.revision).toBe("7")
      expect(result.snapshot.boxes.map((box) => box.id)).toEqual([BOX.shelf, BOX.drawer])
      expect(result.snapshot.aggregates[BOX.shelf].days).toEqual([
        ["2026-01-10", 8000],
        ["2026-03-01", 1000],
      ])
      expect(result.snapshot.aggregates[BOX.drawer]).toMatchObject({ currentValue: 5050, totalAcquisition: 6025 })
      expect(result.snapshot.aggregates[STATS_SNAPSHOT_LOOSE]).toMatchObject({ items: 1, base: 700 })
      const index = indexStatsSnapshot(result.snapshot)
      expect(snapshotScopeStats(index, BOX.shelf)?.currentValue).toBe(150.5)
      expect(snapshotScopeStats(index, STATS_SNAPSHOT_ROOT)?.currentValue).toBe(157.5)
    })

    it("passes on unchanged and too large", async () => {
      await expect(
        loadStatsSnapshot(withRpc({ data: { unchanged: true }, error: null }).supabase, OWNER)
      ).resolves.toEqual({ status: "unchanged" })
      await expect(
        loadStatsSnapshot(withRpc({ data: { too_large: true }, error: null }).supabase, OWNER)
      ).resolves.toEqual({ status: "too-large" })
    })

    it("pages the rows when the function does not exist yet", async () => {
      const { supabase, calls } = withRpc({ data: null, error: { code: "PGRST202", message: "not found" } })
      const result = await loadStatsSnapshot(supabase, OWNER, { today: FIXTURE_TODAY })
      expect(result.status).toBe("ok")
      expect(calls.some((call) => call.table === "items")).toBe(true)
      if (result.status === "ok") expect(result.snapshot).toEqual(await snapshotOf(collectionFixture()))
    })

    it("throws on any other failure of the function", async () => {
      const { supabase, calls } = withRpc({ data: null, error: { code: "57014", message: "statement timeout" } })
      await expect(loadStatsSnapshot(supabase, OWNER)).rejects.toMatchObject({ code: "57014" })
      expect(calls).toHaveLength(0)
    })

    it("can be told to skip the function", async () => {
      const { supabase, rpc } = withRpc({ data: rows, error: null })
      expect((await loadStatsSnapshot(supabase, OWNER, { rpc: false })).status).toBe("ok")
      expect(rpc).not.toHaveBeenCalled()
    })
  })
})
