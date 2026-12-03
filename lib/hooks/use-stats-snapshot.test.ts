import { afterEach, describe, expect, it, vi } from "vitest"
import type { StatsSnapshot } from "@/lib/stats/stats-snapshot"
import { fetchStatsSnapshot } from "./use-stats-snapshot"

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const snapshot: StatsSnapshot = {
  today: "2026-07-01",
  revision: "5",
  boxes: [{ id: "box-1", parent_box_id: null }],
  aggregates: {
    "box-1": { items: 1, currentValue: 300, totalAcquisition: 0, base: 300, days: [], acquisitions: [] },
  },
}

describe("fetchStatsSnapshot", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("reads the whole collection in one request", async () => {
    const fetchMock = stubFetch(200, { snapshot })
    await expect(fetchStatsSnapshot()).resolves.toEqual(snapshot)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe("/api/boxes/stats-snapshot")
  })

  it("sends the revision and day of the snapshot it holds, and keeps that snapshot when told it is unchanged", async () => {
    const fetchMock = stubFetch(200, { unchanged: true })
    // The same object back: whatever was computed from it stays valid.
    expect(await fetchStatsSnapshot(undefined, snapshot)).toBe(snapshot)
    expect(fetchMock.mock.calls[0][0]).toBe("/api/boxes/stats-snapshot?have=5&today=2026-07-01")
  })

  it("takes the new snapshot when the collection changed", async () => {
    const newer = { ...snapshot, revision: "6" }
    stubFetch(200, { snapshot: newer })
    await expect(fetchStatsSnapshot(undefined, snapshot)).resolves.toEqual(newer)
  })

  it("sends nothing for a snapshot with no known revision", async () => {
    const fetchMock = stubFetch(200, { snapshot })
    await fetchStatsSnapshot(undefined, { ...snapshot, revision: null })
    expect(fetchMock.mock.calls[0][0]).toBe("/api/boxes/stats-snapshot")
  })

  it("returns null when the server says the collection is too large", async () => {
    stubFetch(200, { tooLarge: true })
    await expect(fetchStatsSnapshot()).resolves.toBeNull()
  })

  it("throws when the route refuses, answers with no snapshot, or says unchanged to a caller holding none", async () => {
    stubFetch(401, { error: "Unauthorized" })
    await expect(fetchStatsSnapshot()).rejects.toThrow("Failed to load stats snapshot")
    stubFetch(200, {})
    await expect(fetchStatsSnapshot()).rejects.toThrow("Failed to load stats snapshot")
    stubFetch(200, { unchanged: true })
    await expect(fetchStatsSnapshot()).rejects.toThrow("Failed to load stats snapshot")
  })
})
