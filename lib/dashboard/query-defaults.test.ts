import { QueryClient, type Query } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { applyCollectionQueryDefaults } from "./query-defaults"
import { boxSparklinesKey, boxStatsKey, dashboardKeys, statsSnapshotKey } from "./query-keys"

const owner = "e1000000-0000-4000-8000-000000000001"
const NOW = Date.parse("2026-07-01T12:00:00.000Z")

function clientWithDefaults(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, gcTime: 5 * 60_000, refetchOnWindowFocus: false } },
  })
  applyCollectionQueryDefaults(client)
  return client
}

/** What `refetchOnWindowFocus` answers for data loaded `ageMs` ago. */
function focusAnswer(client: QueryClient, queryKey: readonly unknown[], ageMs: number) {
  const option = client.getQueryDefaults(queryKey).refetchOnWindowFocus
  if (typeof option !== "function") return option
  return option({ state: { dataUpdatedAt: NOW - ageMs } } as unknown as Query<any, any, any, any>)
}

describe("applyCollectionQueryDefaults", () => {
  afterEach(() => vi.restoreAllMocks())

  it("keeps the dashboard's folders for 10 minutes and in memory for 30", () => {
    const client = clientWithDefaults()
    const defaults = client.getQueryDefaults(dashboardKeys.items(owner, "root", ""))
    expect(defaults.staleTime).toBe(600_000)
    expect(defaults.gcTime).toBe(1_800_000)
    expect(client.getQueryDefaults(dashboardKeys.boxes(owner, "box-1")).staleTime).toBe(600_000)
  })

  it("reads a folder again on focus once it is a minute old, whatever its stale time says", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    const client = clientWithDefaults()
    const key = dashboardKeys.items(owner, "root", "")
    expect(focusAnswer(client, key, 30_000)).toBe(false)
    // `true` would still wait for the 10 minute stale time; only "always" reads now.
    expect(focusAnswer(client, key, 90_000)).toBe("always")
  })

  it("reads tags, wishlist items and sharing settings again only after an edit", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    const client = clientWithDefaults()
    for (const key of [dashboardKeys.tags(owner), dashboardKeys.unacquired(owner, "box-1"), dashboardKeys.ownerSharing(owner)]) {
      const resolved = client.defaultQueryOptions({ queryKey: key })
      // Never stale on its own, and coming back to the tab does not ask again.
      expect(resolved.staleTime).toBe(Infinity)
      expect(resolved.refetchOnWindowFocus).toBe(false)
      expect(resolved.gcTime).toBe(1_800_000)
    }
    // An edit still reaches them: invalidating marks them out of date whatever the stale time.
    const key = dashboardKeys.tags(owner)
    client.setQueryData(key, [])
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    void client.invalidateQueries({ queryKey: dashboardKeys.all })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    // Items and boxes keep the focus refresh, for changes made on another device.
    expect(focusAnswer(client, dashboardKeys.items(owner, "box-1", ""), 90_000)).toBe("always")
    expect(focusAnswer(client, dashboardKeys.tree(owner), 90_000)).toBe("always")
  })

  it("waits five minutes before the stats are read again on focus", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    const client = clientWithDefaults()
    for (const key of [statsSnapshotKey(owner), boxStatsKey(owner, "root", "", ""), boxSparklinesKey(owner, "a,b")]) {
      expect(client.getQueryDefaults(key).staleTime).toBe(600_000)
      expect(focusAnswer(client, key, 90_000)).toBe(false)
      expect(focusAnswer(client, key, 6 * 60_000)).toBe("always")
    }
  })

  it("leaves other keys with the client's defaults", () => {
    const client = clientWithDefaults()
    const defaults = client.getQueryDefaults(["social", owner, "friends"])
    expect(defaults.staleTime).toBeUndefined()
    expect(defaults.refetchOnWindowFocus).toBeUndefined()
    // So a social query resolves to the client-wide options.
    const resolved = client.defaultQueryOptions({ queryKey: ["social", owner, "friends"] })
    expect(resolved.staleTime).toBe(60_000)
    expect(resolved.refetchOnWindowFocus).toBe(false)
  })

  it("lets a hook's own options win over the defaults", () => {
    const client = clientWithDefaults()
    const resolved = client.defaultQueryOptions({ queryKey: statsSnapshotKey(owner), staleTime: 1234 })
    expect(resolved.staleTime).toBe(1234)
    expect(typeof resolved.refetchOnWindowFocus).toBe("function")
  })
})
