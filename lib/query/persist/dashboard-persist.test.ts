import { QueryClient, type QueryKey } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { dashboardKeys, ROOT_SCOPE, STATS_SNAPSHOT_QUERY_KEY, statsSnapshotKey } from "@/lib/dashboard/query-keys"
import { sharingKeys } from "@/lib/sharing/cache-keys"
import { clearPersistedDashboard, persistEpoch } from "./clear"
import {
  createDashboardPersistWriter,
  isPersistable,
  PERSIST_MAX_AGE_MS,
  PERSIST_SCHEMA,
  restore,
  storedIdOf,
  toStored,
  type DashboardPersistStore,
  type PersistedRecord,
  type PersistWrite,
} from "./dashboard-persist"

const userA = "a1000000-0000-4000-8000-000000000001"
const userB = "b1000000-0000-4000-8000-000000000002"
const boxX = "c1000000-0000-4000-8000-000000000003"
const NOW = 1_800_000_000_000

const snapshotKey = (): QueryKey => statsSnapshotKey(userA)
const snapshot = (revision: string) => ({ today: "2026-12-01", revision, boxes: [], aggregates: {} })

/** The in-memory twin of the IndexedDB store, with the same meta rule. */
function memoryStore() {
  const records = new Map<string, PersistedRecord>()
  let meta: { userId: string; schema: string } | null = null
  const writes: PersistWrite[] = []
  const store: DashboardPersistStore = {
    async load(userId, schema) {
      if (!meta || meta.userId !== userId || meta.schema !== schema) {
        records.clear()
        meta = null
        return []
      }
      return Array.from(records.values())
    },
    async write(change, stillCurrent) {
      await Promise.resolve()
      if (!stillCurrent()) return
      writes.push(change)
      if (!meta || meta.userId !== change.userId || meta.schema !== change.schema) records.clear()
      meta = { userId: change.userId, schema: change.schema }
      change.deletes.forEach((id) => records.delete(id))
      change.puts.forEach((record) => records.set(record.id, record))
    },
    async clear() {
      records.clear()
      meta = null
    },
  }
  return { store, records, writes }
}

function manualTimer() {
  let pending: (() => void) | null = null
  return {
    setTimer: (callback: () => void) => {
      pending = callback
      return 1
    },
    clearTimer: () => {
      pending = null
    },
    fire: () => {
      const callback = pending
      pending = null
      callback?.()
    },
    get scheduled() {
      return pending !== null
    },
  }
}

function recordFor(client: QueryClient, queryKey: QueryKey, userId = userA, now = NOW): PersistedRecord {
  const query = client.getQueryCache().find({ queryKey, exact: true })
  const record = query ? toStored(query, { userId, now }) : null
  if (!record) throw new Error("no record")
  return record
}

afterEach(() => {
  vi.useRealTimers()
})

describe("isPersistable", () => {
  it("accepts this user's opened-folder items and wishlist, and the stats snapshot", () => {
    expect(isPersistable(dashboardKeys.items(userA, boxX, ""), userA)).toBe(true)
    expect(isPersistable(dashboardKeys.unacquired(userA, boxX), userA)).toBe(true)
    expect(isPersistable(snapshotKey(), userA)).toBe(true)
  })

  it("rejects the root, searches, the tree, boxes, tags, owner sharing, public keys and other users", () => {
    expect(isPersistable(dashboardKeys.items(userA, ROOT_SCOPE, ""), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.unacquired(userA, ROOT_SCOPE), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.items(userA, boxX, "lamp"), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.tree(userA), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.boxes(userA, boxX), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.boxes(userA, ROOT_SCOPE), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.tags(userA), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.ownerSharing(userA), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.items(userB, boxX, ""), userA)).toBe(false)
    expect(isPersistable(dashboardKeys.unacquired(userB, boxX), userA)).toBe(false)
    expect(isPersistable(statsSnapshotKey(userB), userA)).toBe(false)
    // A snapshot key with no owner, or with anything after the owner, is not this user's snapshot.
    expect(isPersistable([STATS_SNAPSHOT_QUERY_KEY], userA)).toBe(false)
    expect(isPersistable([STATS_SNAPSHOT_QUERY_KEY, 0], userA)).toBe(false)
    expect(isPersistable([STATS_SNAPSHOT_QUERY_KEY, userA, 0], userA)).toBe(false)
    expect(
      isPersistable(sharingKeys.public(userB, { kind: "authenticated", userId: userA }, { surface: "profile" }), userA)
    ).toBe(false)
    expect(isPersistable(["box-stats", boxX], userA)).toBe(false)
    expect(isPersistable(dashboardKeys.items(userA, boxX, ""), "")).toBe(false)
  })
})

describe("toStored", () => {
  it("keeps loaded data only, without error fields", () => {
    const client = new QueryClient()
    const key = dashboardKeys.items(userA, boxX, "")
    client.setQueryData(key, [{ id: "item-1", name: "Lamp", current_value: 12 }])
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!
    query.setState({
      error: new Error("old failure"),
      fetchFailureReason: new Error("old failure"),
      fetchFailureCount: 2,
    })
    const record = toStored(query, { userId: userA, now: NOW })!
    expect(record.query.state.error).toBeNull()
    expect(record.query.state.fetchFailureReason).toBeNull()
    expect(record.query.state.fetchFailureCount).toBe(0)
    expect(record.query.state.data).toEqual([{ id: "item-1", name: "Lamp", current_value: 12 }])
    expect(JSON.stringify(record)).not.toContain("old failure")
  })

  it("keeps nothing for a pending query or a snapshot refused as too large", () => {
    const client = new QueryClient()
    client.setQueryData(snapshotKey(), null)
    const refused = client.getQueryCache().find({ queryKey: snapshotKey(), exact: true })!
    expect(toStored(refused, { userId: userA, now: NOW })).toBeNull()
    const pending = client.getQueryCache().build(client, { queryKey: dashboardKeys.items(userA, boxX, "") })
    expect(toStored(pending, { userId: userA, now: NOW })).toBeNull()
  })

  it("keeps the snapshot under its own key, the one a fresh page reads", () => {
    const client = new QueryClient()
    client.setQueryData(snapshotKey(), snapshot("9"))
    expect(recordFor(client, snapshotKey()).query.queryKey).toEqual(statsSnapshotKey(userA))
    expect(storedIdOf(snapshotKey(), userA)).toBe(recordFor(client, snapshotKey()).id)
  })
})

describe("writer", () => {
  function setup(store: DashboardPersistStore) {
    const client = new QueryClient()
    const timer = manualTimer()
    const writer = createDashboardPersistWriter({
      client,
      store,
      userId: userA,
      epoch: persistEpoch,
      now: () => NOW,
      setTimer: timer.setTimer,
      clearTimer: timer.clearTimer,
    })
    const stop = writer.start()
    return { client, timer, writer, stop }
  }

  it("writes only kept queries, never the owner-sharing token or root and tag entries", async () => {
    const { store, records } = memoryStore()
    const { client, writer } = setup(store)
    client.setQueryData(dashboardKeys.ownerSharing(userA), {
      available: true,
      wishlistShareToken: "secret-token",
      wishlistIsPublic: true,
    })
    client.setQueryData(dashboardKeys.items(userA, ROOT_SCOPE, ""), [{ id: "root-item" }])
    client.setQueryData(dashboardKeys.boxes(userA, boxX), { boxes: [] })
    client.setQueryData(dashboardKeys.tags(userA), [{ id: "tag-1" }])
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1", name: "Lamp" }])
    client.setQueryData(dashboardKeys.unacquired(userA, boxX), [{ id: "wish-1" }])
    client.setQueryData(snapshotKey(), snapshot("7"))
    await writer.flush()

    const stored = JSON.stringify(Array.from(records.values()))
    expect(stored).not.toContain("wishlistShareToken")
    expect(stored).not.toContain("secret-token")
    expect(stored).not.toContain("root-item")
    expect(stored).not.toContain("tag-1")
    expect(Array.from(records.values()).map((record) => record.query.queryKey)).toEqual(
      expect.arrayContaining([
        dashboardKeys.items(userA, boxX, ""),
        dashboardKeys.unacquired(userA, boxX),
        snapshotKey(),
      ])
    )
    expect(records.size).toBe(3)
  })

  it("throttles writes and sends only the ids that changed", async () => {
    const { store, writes } = memoryStore()
    const { client, timer } = setup(store)
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }])
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-2" }])
    client.setQueryData(dashboardKeys.unacquired(userA, boxX), [{ id: "wish-1" }])
    expect(writes).toHaveLength(0)
    expect(timer.scheduled).toBe(true)
    timer.fire()
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]!.puts).toHaveLength(2)

    client.setQueryData(dashboardKeys.unacquired(userA, boxX), [{ id: "wish-2" }])
    timer.fire()
    await vi.waitFor(() => expect(writes).toHaveLength(2))
    expect(writes[1]!.puts.map((record) => record.query.queryKey)).toEqual([dashboardKeys.unacquired(userA, boxX)])
  })

  it("deletes the record of an invalidated query until it is read again", async () => {
    const { store, records } = memoryStore()
    const { client, writer } = setup(store)
    const key = dashboardKeys.items(userA, boxX, "")
    client.setQueryData(key, [{ id: "item-1" }])
    await writer.flush()
    expect(records.size).toBe(1)
    await client.invalidateQueries({ queryKey: dashboardKeys.itemsOf(userA) })
    await writer.flush()
    expect(records.size).toBe(0)
    client.setQueryData(key, [{ id: "item-2" }])
    await writer.flush()
    expect(records.size).toBe(1)
  })

  it("keeps the record of a query garbage-collected from the cache", async () => {
    const { store, records } = memoryStore()
    const { client, writer } = setup(store)
    const key = dashboardKeys.items(userA, boxX, "")
    client.setQueryData(key, [{ id: "item-1" }])
    await writer.flush()
    client.removeQueries({ queryKey: key })
    await writer.flush()
    expect(records.size).toBe(1)
  })

  it("writes nothing that was scheduled before a clear", async () => {
    const { store, records, writes } = memoryStore()
    const { client, timer, writer } = setup(store)
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }])
    expect(timer.scheduled).toBe(true)
    await clearPersistedDashboard(store)
    timer.fire()
    await writer.flush()
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-2" }])
    await writer.flush()
    expect(writes).toHaveLength(0)
    expect(records.size).toBe(0)
    expect(writer.stopped()).toBe(true)
  })

  it("writes nothing when the clear lands while a write waits for the store", async () => {
    const { store, records } = memoryStore()
    const { client, writer } = setup(store)
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }])
    const flushing = writer.flush()
    void clearPersistedDashboard(store)
    await flushing
    expect(records.size).toBe(0)
  })

  it("does not write back what a restore puts in the cache", async () => {
    const { store, writes } = memoryStore()
    const { client, writer } = setup(store)
    const source = new QueryClient()
    source.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }], { updatedAt: NOW - 1000 })
    const record = recordFor(source, dashboardKeys.items(userA, boxX, ""))
    writer.quietly(() => restore(client, [record], { userId: userA, now: NOW }))
    await writer.flush()
    expect(writes).toHaveLength(0)
  })

  it("survives a store whose every operation throws", async () => {
    const throwing: DashboardPersistStore = {
      load: () => {
        throw new Error("blocked")
      },
      write: () => {
        throw new Error("blocked")
      },
      clear: () => {
        throw new Error("blocked")
      },
    }
    const { client, writer } = setup(throwing)
    client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }])
    await expect(writer.flush()).resolves.toBeUndefined()
    await expect(clearPersistedDashboard(throwing)).resolves.toBeUndefined()
    const rejecting: DashboardPersistStore = {
      load: () => Promise.reject(new Error("blocked")),
      write: () => Promise.reject(new Error("blocked")),
      clear: () => Promise.reject(new Error("blocked")),
    }
    const second = setup(rejecting)
    second.client.setQueryData(dashboardKeys.items(userA, boxX, ""), [{ id: "item-1" }])
    await expect(second.writer.flush()).resolves.toBeUndefined()
    await expect(clearPersistedDashboard(rejecting)).resolves.toBeUndefined()
    expect(client.getQueryData(dashboardKeys.items(userA, boxX, ""))).toEqual([{ id: "item-1" }])
  })
})

describe("restore", () => {
  function storedItems(updatedAt: number, userId = userA) {
    const source = new QueryClient()
    const key = dashboardKeys.items(userId, boxX, "")
    source.setQueryData(key, [{ id: "kept-item", name: "Lamp" }], { updatedAt })
    return recordFor(source, key, userId)
  }

  it("restores kept records marked invalidated", () => {
    const client = new QueryClient()
    const count = restore(client, [storedItems(NOW - 60_000)], { userId: userA, now: NOW })
    expect(count).toBe(1)
    const query = client.getQueryCache().find({ queryKey: dashboardKeys.items(userA, boxX, ""), exact: true })!
    expect(query.state.data).toEqual([{ id: "kept-item", name: "Lamp" }])
    expect(query.state.isInvalidated).toBe(true)
    expect(query.state.fetchStatus).toBe("idle")
    expect(query.isStale()).toBe(true)
  })

  it("drops expired, wrong-schema and wrong-user records", () => {
    const client = new QueryClient()
    const expired = storedItems(NOW - PERSIST_MAX_AGE_MS - 1)
    const otherSchema = { ...storedItems(NOW - 1000), schema: `${PERSIST_SCHEMA}-old` }
    const otherUserKey = storedItems(NOW - 1000, userB)
    const otherUserLabel = { ...storedItems(NOW - 1000), userId: userB }
    expect(restore(client, [expired, otherSchema, otherUserKey, otherUserLabel], { userId: userA, now: NOW })).toBe(0)
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })

  it("never restores a record whose key is not kept, even if one was stored", () => {
    const client = new QueryClient()
    const source = new QueryClient()
    source.setQueryData(dashboardKeys.ownerSharing(userA), { wishlistShareToken: "secret" }, { updatedAt: NOW - 1000 })
    const record = recordFor(source, dashboardKeys.ownerSharing(userA))
    expect(restore(client, [record], { userId: userA, now: NOW })).toBe(0)
  })

  it("keeps newer data the cache already holds", () => {
    const client = new QueryClient()
    const key = dashboardKeys.items(userA, boxX, "")
    client.setQueryData(key, [{ id: "fresh-item" }], { updatedAt: NOW - 10 })
    restore(client, [storedItems(NOW - 60_000)], { userId: userA, now: NOW })
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!
    expect(query.state.data).toEqual([{ id: "fresh-item" }])
    expect(query.state.isInvalidated).toBe(false)
  })

  it("gives a loading query the kept data and lets its fetch finish", async () => {
    const client = new QueryClient()
    let release: (value: unknown) => void = () => undefined
    const key = snapshotKey()
    const fetching = client.fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    })
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!
    expect(query.state.fetchStatus).toBe("fetching")

    const source = new QueryClient()
    source.setQueryData(key, snapshot("5"), { updatedAt: NOW - 1000 })
    restore(client, [recordFor(source, key)], { userId: userA, now: NOW })
    expect(query.state.data).toEqual(snapshot("5"))
    expect(query.state.status).toBe("success")
    expect(query.state.fetchStatus).toBe("fetching")

    release(snapshot("6"))
    await fetching
    expect(query.state.data).toEqual(snapshot("6"))
    expect(query.state.isInvalidated).toBe(false)
  })

  it("round-trips through the store for the same user and is cleared for another", async () => {
    const { store } = memoryStore()
    const record = storedItems(NOW - 1000)
    await store.write({ userId: userA, schema: PERSIST_SCHEMA, savedAt: NOW, puts: [record], deletes: [] }, () => true)
    expect(await store.load(userA, PERSIST_SCHEMA)).toHaveLength(1)
    expect(await store.load(userB, PERSIST_SCHEMA)).toHaveLength(0)
    expect(await store.load(userA, PERSIST_SCHEMA)).toHaveLength(0)
  })
})
