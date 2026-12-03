import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BOX, collectionFixture, FIXTURE_NOW, FIXTURE_TODAY, OWNER } from "@/lib/stats/testing/collection-fixture"
import { createFakeSupabase, type FakeSupabaseOptions, type FakeTables } from "@/lib/stats/testing/fake-supabase"
import { STATS_SNAPSHOT_MAX_ROWS } from "@/lib/stats/stats-snapshot"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockEnsureGraphUser, mockLoadGraphStatsSnapshotRows } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
  mockLoadGraphStatsSnapshotRows: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))

vi.mock("@/lib/data/stats/neo4j", () => ({
  loadGraphStatsSnapshotRows: mockLoadGraphStatsSnapshotRows,
}))

async function getSnapshot(tables: FakeTables, options: FakeSupabaseOptions = { userId: OWNER }, query = "") {
  const fake = createFakeSupabase(tables, options)
  mockCreateSupabaseServerClient.mockResolvedValue(fake.client)
  const response = await GET(new Request(`http://localhost/api/boxes/stats-snapshot${query}`) as never)
  return { response, calls: fake.calls }
}

function withRevision(revision: number): FakeTables {
  return { ...collectionFixture(), users: [{ id: OWNER, sharing_revision: revision }] }
}

describe("GET /api/boxes/stats-snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(FIXTURE_NOW)
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session and reads nothing", async () => {
    const { response, calls } = await getSnapshot(collectionFixture(), { userId: null })
    expect(response.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("returns the caller's snapshot, built for today", async () => {
    const { response } = await getSnapshot(withRevision(9))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.snapshot.today).toBe(FIXTURE_TODAY)
    expect(body.snapshot.revision).toBe("9")
    expect(body.snapshot.boxes).toHaveLength(5)
    expect(body.snapshot.boxes[0]).toEqual({ id: BOX.shelf, parent_box_id: null })
    expect(body.snapshot.aggregates[BOX.shelf].currentValue).toBe(10000)
  })

  it("answers unchanged, reading only the revision, when the caller's snapshot is current", async () => {
    const { response, calls } = await getSnapshot(withRevision(9), { userId: OWNER }, `?have=9&today=${FIXTURE_TODAY}`)
    expect(await response.json()).toEqual({ unchanged: true })
    expect(calls.map((call) => call.table)).toEqual(["users"])
  })

  it("reads again for a snapshot built on another day, or at another revision", async () => {
    const yesterday = await getSnapshot(withRevision(9), { userId: OWNER }, "?have=9&today=2026-06-30")
    expect((await yesterday.response.json()).snapshot.today).toBe(FIXTURE_TODAY)
    const older = await getSnapshot(withRevision(9), { userId: OWNER }, `?have=8&today=${FIXTURE_TODAY}`)
    expect((await older.response.json()).snapshot.revision).toBe("9")
  })

  it("returns 500 when a read fails", async () => {
    const { response } = await getSnapshot(collectionFixture(), { userId: OWNER, failTables: ["items"] })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Failed to load stats snapshot" })
  })

  describe("in neo4j mode", () => {
    beforeEach(() => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      mockEnsureGraphUser.mockResolvedValue(undefined)
    })

    it("reads the graph for the session user, with the row limit and the caller's revision", async () => {
      mockLoadGraphStatsSnapshotRows.mockResolvedValue({
        status: "ok",
        rows: {
          revision: "12",
          boxes: [
            { id: BOX.drawer, parent_box_id: BOX.shelf },
            { id: BOX.shelf, parent_box_id: null },
          ],
          items: [
            { id: "item-1", box_id: BOX.drawer, current_value: 5, acquisition_date: null, acquisition_price: null },
          ],
          records: [{ item_id: "item-1", value: 4, recorded_at: "2026-01-01T00:00:00+00:00" }],
        },
      })
      const { response, calls } = await getSnapshot({}, { userId: OWNER }, `?have=11&today=${FIXTURE_TODAY}`)
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(0)
      expect(mockEnsureGraphUser).toHaveBeenCalledWith(OWNER)
      expect(mockLoadGraphStatsSnapshotRows).toHaveBeenCalledWith(OWNER, STATS_SNAPSHOT_MAX_ROWS, "11")
      expect(await response.json()).toEqual({
        snapshot: {
          today: FIXTURE_TODAY,
          revision: "12",
          // Boxes come back in id order whatever order the graph returned them in.
          boxes: [
            { id: BOX.shelf, parent_box_id: null },
            { id: BOX.drawer, parent_box_id: BOX.shelf },
          ],
          aggregates: {
            [BOX.drawer]: {
              items: 1,
              currentValue: 500,
              totalAcquisition: 0,
              base: 0,
              days: [["2026-01-01", 400]],
              acquisitions: [],
            },
          },
        },
      })
    })

    it("passes on unchanged and too large", async () => {
      mockLoadGraphStatsSnapshotRows.mockResolvedValue({ status: "unchanged" })
      expect(await (await getSnapshot({})).response.json()).toEqual({ unchanged: true })
      mockLoadGraphStatsSnapshotRows.mockResolvedValue({ status: "too-large" })
      expect(await (await getSnapshot({})).response.json()).toEqual({ tooLarge: true })
    })
  })
})
