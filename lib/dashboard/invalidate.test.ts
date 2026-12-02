import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import {
  invalidateCollectionCaches,
  invalidateCollectionStats,
  invalidateItemLists,
  invalidateTagLists,
} from "./invalidate"
import { boxSparklinesKey, boxStatsKey, dashboardKeys, statsSnapshotKey } from "./query-keys"

const owner = "e1000000-0000-4000-8000-000000000001"

const dashboard = [
  dashboardKeys.boxes(owner, "root"),
  dashboardKeys.items(owner, "box-1", ""),
  dashboardKeys.unacquired(owner, "box-1"),
  dashboardKeys.tags(owner),
  dashboardKeys.ownerSharing(owner),
]
const stats = [statsSnapshotKey(owner), boxStatsKey(owner, "root", "", ""), boxSparklinesKey(owner, "a,b")]
const other = ["social", owner, "friends"]

function seeded(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  for (const key of [...dashboard, ...stats, other]) client.setQueryData(key, { seeded: true })
  return client
}

function invalidated(client: QueryClient, key: readonly unknown[]): boolean | undefined {
  return client.getQueryState(key)?.isInvalidated
}

describe("invalidateCollectionCaches", () => {
  it("invalidates every dashboard and stats key and nothing else", async () => {
    const client = seeded()
    await invalidateCollectionCaches(client)
    for (const key of [...dashboard, ...stats]) expect(invalidated(client, key)).toBe(true)
    expect(invalidated(client, other)).toBe(false)
  })

  it("does not read a query nobody is showing, only marks it stale", async () => {
    const client = new QueryClient()
    const queryFn = vi.fn(async () => ["item"])
    await client.prefetchQuery({ queryKey: dashboardKeys.items(owner, "box-2", ""), queryFn })
    queryFn.mockClear()
    await invalidateCollectionCaches(client)
    expect(queryFn).toHaveBeenCalledTimes(0)
    expect(invalidated(client, dashboardKeys.items(owner, "box-2", ""))).toBe(true)
  })

  it("reads again a query on screen", async () => {
    const client = new QueryClient()
    const queryFn = vi.fn(async () => ["item"])
    const observer = new QueryObserver(client, { queryKey: dashboardKeys.items(owner, "root", ""), queryFn })
    const unsubscribe = observer.subscribe(() => undefined)
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(["item"]))
    expect(queryFn).toHaveBeenCalledTimes(1)
    await invalidateCollectionCaches(client)
    expect(queryFn).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
})

describe("invalidateCollectionStats", () => {
  it("invalidates the stats keys and leaves the folders fresh", async () => {
    const client = seeded()
    await invalidateCollectionStats(client)
    for (const key of stats) expect(invalidated(client, key)).toBe(true)
    for (const key of [...dashboard, other]) expect(invalidated(client, key)).toBe(false)
  })
})

describe("narrow invalidations", () => {
  it("invalidateItemLists reaches every owner's items and wishlists, not boxes or tags", async () => {
    const client = seeded()
    await invalidateItemLists(client)
    expect(invalidated(client, dashboardKeys.items(owner, "box-1", ""))).toBe(true)
    expect(invalidated(client, dashboardKeys.unacquired(owner, "box-1"))).toBe(true)
    expect(invalidated(client, dashboardKeys.boxes(owner, "root"))).toBe(false)
    expect(invalidated(client, dashboardKeys.tags(owner))).toBe(false)
  })

  it("invalidateTagLists reaches only the tags", async () => {
    const client = seeded()
    await invalidateTagLists(client)
    expect(invalidated(client, dashboardKeys.tags(owner))).toBe(true)
    expect(invalidated(client, dashboardKeys.items(owner, "box-1", ""))).toBe(false)
  })
})
