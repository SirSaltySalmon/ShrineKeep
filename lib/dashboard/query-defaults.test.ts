import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { applyCollectionQueryDefaults } from "./query-defaults"
import { boxSparklinesKey, boxStatsKey, dashboardKeys, statsSnapshotKey } from "./query-keys"

const owner = "e1000000-0000-4000-8000-000000000001"

function clientWithDefaults(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, gcTime: 5 * 60_000, refetchOnWindowFocus: false } },
  })
  applyCollectionQueryDefaults(client)
  return client
}

const collectionKeys = [
  dashboardKeys.tree(owner),
  dashboardKeys.boxes(owner, "box-1"),
  dashboardKeys.items(owner, "root", ""),
  dashboardKeys.unacquired(owner, "box-1"),
  dashboardKeys.tags(owner),
  dashboardKeys.ownerSharing(owner),
  statsSnapshotKey(owner),
  boxStatsKey(owner, "root", "", ""),
  boxSparklinesKey(owner, "a,b"),
]

describe("applyCollectionQueryDefaults", () => {
  it("never lets the collection go out of date by age, and never reads it again on focus or reconnect", () => {
    const client = clientWithDefaults()
    for (const key of collectionKeys) {
      const resolved = client.defaultQueryOptions({ queryKey: key })
      expect(resolved.staleTime).toBe(Infinity)
      expect(resolved.refetchOnWindowFocus).toBe(false)
      expect(resolved.refetchOnReconnect).toBe(false)
      expect(resolved.gcTime).toBe(1_800_000)
    }
  })

  it("does not read loaded data again when it is used later, however old", async () => {
    vi.useFakeTimers()
    try {
      const client = clientWithDefaults()
      const key = dashboardKeys.items(owner, "box-1", "")
      const read = vi.fn(async () => ["item"])
      await client.fetchQuery({ queryKey: key, queryFn: read })
      vi.setSystemTime(Date.now() + 20 * 60_000)
      await client.fetchQuery({ queryKey: key, queryFn: read })
      await client.prefetchQuery({ queryKey: key, queryFn: read })
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("reads it again after an edit invalidates it", async () => {
    const client = clientWithDefaults()
    const key = dashboardKeys.tags(owner)
    const read = vi.fn(async () => ["tag"])
    await client.fetchQuery({ queryKey: key, queryFn: read })
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    await client.invalidateQueries({ queryKey: dashboardKeys.all })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    await client.fetchQuery({ queryKey: key, queryFn: read })
    expect(read).toHaveBeenCalledTimes(2)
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
    expect(resolved.refetchOnWindowFocus).toBe(false)
  })
})
