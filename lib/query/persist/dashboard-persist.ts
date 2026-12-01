/**
 * Keeps a little of the dashboard's React Query cache across page reloads.
 *
 * A reload always lands on the root folder, which the server renders, so the root's
 * boxes and items, the tags and the owner's sharing are never kept: the server has just
 * sent fresher copies. What is kept is what a reload would otherwise wait for: the items
 * and wishlist of folders the owner opened, and the stats snapshot every box's figures
 * are derived from. Restored entries show at once and are marked invalidated, so each is
 * read again once, on first use (for the snapshot that is the cheap revision check).
 *
 * This file is pure (no React, no `window`, no IndexedDB) so it can be tested with a real
 * `QueryClient` and an in-memory store. The IndexedDB store is `idb-store.ts`; the
 * component that wires it to the page is `components/dashboard-cache-persister.tsx`.
 */

import {
  hashKey,
  hydrate,
  type DehydratedState,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"
import { ROOT_SCOPE, STATS_SNAPSHOT_QUERY_KEY } from "@/lib/dashboard/query-keys"
import { getClientDataBackend } from "@/lib/data/backend"

/**
 * Version of the stored format. Bump it when a stored shape changes; records written
 * under another version are discarded, never read.
 */
export const PERSIST_FORMAT_VERSION = 1

/**
 * The schema a record must carry to be restored: the format version and the data backend
 * the page talks to. The two backends do not share ids or revisions, so switching one for
 * the other discards everything kept under the old one.
 */
export const PERSIST_SCHEMA = `${PERSIST_FORMAT_VERSION}:${getClientDataBackend()}`

/** Records whose data is older than this are dropped instead of restored. */
export const PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** At most one write per this many milliseconds. */
export const PERSIST_THROTTLE_MS = 1000

type DehydratedQuery = DehydratedState["queries"][number]

/** One kept query. `id` is the storage key: the hash of the key it is restored under. */
export interface PersistedRecord {
  id: string
  userId: string
  schema: string
  savedAt: number
  query: DehydratedQuery
}

/** A batch of changes for the store: records to put and record ids to delete. */
export interface PersistWrite {
  userId: string
  schema: string
  savedAt: number
  puts: PersistedRecord[]
  deletes: string[]
}

/**
 * Where records live. The browser uses IndexedDB (`idb-store.ts`); tests use memory.
 * Implementations never throw and never reject: a store that cannot work does nothing.
 */
export interface DashboardPersistStore {
  /**
   * The records kept for this user and schema. When the store holds another user's or
   * another schema's records, it deletes them all first and returns none.
   */
  load(userId: string, schema: string): Promise<PersistedRecord[]>
  /**
   * Applies a batch. `stillCurrent` is asked again right before anything is written, so
   * a write that was waiting while the store was cleared writes nothing.
   */
  write(change: PersistWrite, stillCurrent: () => boolean): Promise<void>
  /** Deletes every record and the store's note of whose records they are. */
  clear(): Promise<void>
}

/**
 * Runs a store operation and resolves with its result, or with `fallback` when it throws
 * or rejects: a broken store must never break the page.
 */
export function settle<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return Promise.resolve(operation()).catch(() => fallback)
  } catch {
    return Promise.resolve(fallback)
  }
}

/* -------------------------------------------------------------------------- */
/* Which queries are kept                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Whether a key is a stats snapshot key of this user. The snapshot key may or may not
 * carry the owner's id; any text in it must be this user's id, and a key with none is
 * taken to be the mounted user's, since the cache is cleared whenever the account changes.
 * This is the one place to adapt if the snapshot key changes shape.
 */
export function isStatsSnapshotKey(queryKey: QueryKey, userId: string): boolean {
  if (queryKey[0] !== STATS_SNAPSHOT_QUERY_KEY) return false
  for (let index = 1; index < queryKey.length; index++) {
    const part = queryKey[index]
    if (typeof part === "string" && part !== userId) return false
    if (part !== null && typeof part === "object") return false
  }
  return true
}

/**
 * Whether a query may be written to browser storage. True only for this user's items
 * and wishlist entries of an opened folder (not the root, which the server renders) with
 * no search text, and for the stats snapshot. Everything else stays in memory: the box
 * tree and folder boxes, tags, the owner's sharing (it holds the wishlist share token),
 * public and social keys, and anything of another user.
 */
export function isPersistable(queryKey: QueryKey, userId: string): boolean {
  if (!userId) return false
  if (isStatsSnapshotKey(queryKey, userId)) return true
  if (queryKey[0] !== "dashboard" || queryKey[2] !== userId) return false
  const kind = queryKey[1]
  const scope = queryKey[3]
  if (typeof scope !== "string" || scope === "" || scope === ROOT_SCOPE) return false
  if (kind === "items") return queryKey.length === 5 && queryKey[4] === ""
  if (kind === "unacquired") return queryKey.length === 4
  return false
}

/**
 * The key a query is kept and restored under. A fresh page reads the snapshot under
 * refresh key 0, so the snapshot is kept under that key whatever refresh key it was read
 * with: the newest one read is the one the next page load shows at once.
 */
export function storedKeyOf(queryKey: QueryKey, userId: string): QueryKey {
  if (!isStatsSnapshotKey(queryKey, userId)) return queryKey
  const last = queryKey.length - 1
  if (last < 1 || typeof queryKey[last] !== "number") return queryKey
  return queryKey.slice(0, last).concat(0)
}

/** The storage id of a query: the hash of the key it is kept under. */
export function storedIdOf(queryKey: QueryKey, userId: string): string {
  return hashKey(storedKeyOf(queryKey, userId))
}

/**
 * What a query is written as, or null when it has nothing worth keeping (not loaded,
 * failed, or a snapshot the server refused as too large). The error fields are dropped
 * and the fetch state is reset: a restored query is idle until something reads it.
 */
export function toStored(
  query: Pick<Query, "queryKey" | "state">,
  context: { userId: string; now: number }
): PersistedRecord | null {
  const { state } = query
  if (state.status !== "success" || state.data === undefined || state.data === null) return null
  const queryKey = storedKeyOf(query.queryKey, context.userId)
  const id = hashKey(queryKey)
  return {
    id,
    userId: context.userId,
    schema: PERSIST_SCHEMA,
    savedAt: context.now,
    query: {
      queryKey,
      queryHash: id,
      dehydratedAt: context.now,
      state: {
        data: state.data,
        dataUpdateCount: state.dataUpdateCount,
        dataUpdatedAt: state.dataUpdatedAt,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: false,
        status: "success",
        fetchStatus: "idle",
      },
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Restoring                                                                  */
/* -------------------------------------------------------------------------- */

/** Whether a record may be restored for this user now. */
export function isRestorable(record: PersistedRecord, context: { userId: string; now: number }): boolean {
  if (!record || typeof record !== "object" || !record.query || !record.query.state) return false
  if (record.schema !== PERSIST_SCHEMA || record.userId !== context.userId) return false
  if (record.query.state.status !== "success" || record.query.state.data == null) return false
  if (!isPersistable(record.query.queryKey, context.userId)) return false
  const age = context.now - record.query.state.dataUpdatedAt
  return age >= 0 && age <= PERSIST_MAX_AGE_MS
}

/**
 * Puts the kept records into the cache. Records of another user or schema, or older than
 * a day, are dropped. The rest are marked invalidated, so they show at once and are read
 * again once on first use. A query the cache already holds newer data for keeps it; one
 * that is loading gets the kept data to show and goes on loading. Returns how many
 * records were offered to the cache.
 */
export function restore(
  client: QueryClient,
  records: readonly PersistedRecord[],
  context: { userId: string; now: number }
): number {
  const queries: DehydratedQuery[] = []
  records.forEach((record) => {
    if (!isRestorable(record, context)) return
    queries.push({
      queryKey: record.query.queryKey,
      queryHash: record.query.queryHash,
      dehydratedAt: record.query.dehydratedAt,
      state: { ...record.query.state, isInvalidated: true, fetchStatus: "idle" },
    })
  })
  if (queries.length > 0) hydrate(client, { mutations: [], queries })
  return queries.length
}

/* -------------------------------------------------------------------------- */
/* Writing                                                                    */
/* -------------------------------------------------------------------------- */

export interface DashboardPersistWriterOptions {
  client: QueryClient
  store: DashboardPersistStore
  userId: string
  /** The clear epoch (`persistEpoch` in `clear.ts`). Once it moves, this writer stops for good. */
  epoch: () => number
  now?: () => number
  throttleMs?: number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface DashboardPersistWriter {
  /** Starts watching the cache. Returns the function that stops it (without flushing). */
  start(): () => void
  /** Writes what changed since the last write, now. */
  flush(): Promise<void>
  /** Runs `apply` with cache events ignored, so restoring does not write the records straight back. */
  quietly<T>(apply: () => T): T
  /** Whether a clear has happened since this writer was made. */
  stopped(): boolean
}

/**
 * Watches the query cache and writes the kept queries that changed, at most once per
 * `throttleMs`. Only the ids that changed are looked at. A query marked out of date has
 * its record deleted until it is read again, so a reload does not show contents known to
 * be old. A query that leaves the cache keeps its record: removal is almost always React
 * Query's garbage collection of a folder nobody is looking at, which is exactly what the
 * next reload should get back (the record still expires after a day, and sign-out clears
 * everything). After a clear (the epoch moves) it writes nothing ever again, including a
 * write that was already scheduled.
 */
export function createDashboardPersistWriter(options: DashboardPersistWriterOptions): DashboardPersistWriter {
  const {
    client,
    store,
    userId,
    epoch,
    now = () => Date.now(),
    throttleMs = PERSIST_THROTTLE_MS,
    setTimer = (callback, ms) => setTimeout(callback, ms),
    clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  } = options
  const startEpoch = epoch()
  const changed: Record<string, true> = {}
  let hasChanges = false
  let timer: unknown = null
  let quiet = 0

  const stillCurrent = () => epoch() === startEpoch

  const forget = () => {
    Object.keys(changed).forEach((id) => {
      delete changed[id]
    })
    hasChanges = false
  }

  const flush = async (): Promise<void> => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    if (!hasChanges) return
    if (!stillCurrent()) {
      forget()
      return
    }
    const ids = Object.keys(changed)
    forget()
    const wanted: Record<string, true> = {}
    ids.forEach((id) => {
      wanted[id] = true
    })

    // The newest loaded query for each changed id (several snapshot keys share one id).
    const best: Record<string, Query> = {}
    client.getQueryCache().getAll().forEach((query) => {
      if (!isPersistable(query.queryKey, userId)) return
      const id = storedIdOf(query.queryKey, userId)
      if (!wanted[id] || query.state.status !== "success") return
      const held = best[id]
      if (!held || query.state.dataUpdatedAt > held.state.dataUpdatedAt) best[id] = query
    })

    const time = now()
    const puts: PersistedRecord[] = []
    const deletes: string[] = []
    ids.forEach((id) => {
      const query = best[id]
      // Gone from the cache, or loading or failed: the record stays as it is.
      if (!query) return
      const record = query.state.isInvalidated ? null : toStored(query, { userId, now: time })
      if (record) puts.push(record)
      else deletes.push(id)
    })
    if (puts.length === 0 && deletes.length === 0) return
    await settle(
      () => store.write({ userId, schema: PERSIST_SCHEMA, savedAt: time, puts, deletes }, stillCurrent),
      undefined
    )
  }

  const schedule = () => {
    if (timer !== null) return
    timer = setTimer(() => {
      timer = null
      void flush()
    }, throttleMs)
  }

  return {
    start() {
      return client.getQueryCache().subscribe((event) => {
        if (quiet > 0 || !stillCurrent()) return
        if (event.type !== "updated") return
        const action = event.action.type
        if (action !== "success" && action !== "setState" && action !== "invalidate") return
        if (!isPersistable(event.query.queryKey, userId)) return
        changed[storedIdOf(event.query.queryKey, userId)] = true
        hasChanges = true
        schedule()
      })
    },
    flush,
    quietly(apply) {
      quiet += 1
      try {
        return apply()
      } finally {
        quiet -= 1
      }
    },
    stopped: () => !stillCurrent(),
  }
}
