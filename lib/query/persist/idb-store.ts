/**
 * The IndexedDB side of the dashboard cache persistence (`dashboard-persist.ts`).
 *
 * One database with two object stores: `queries` holds one record per kept query, by its
 * id; `meta` holds one record saying whose records they are and in which schema. When the
 * meta names another user or schema, everything is deleted before anything is read or
 * written. IndexedDB may be missing or refuse to open (private mode, storage disabled,
 * webview quirks): every operation then does nothing and the app works as before.
 */

import type { DashboardPersistStore, PersistedRecord, PersistWrite } from "./dashboard-persist"

const DB_NAME = "shrinekeep-dashboard-cache"
const DB_VERSION = 1
const QUERIES = "queries"
const META = "meta"
const META_KEY = "meta"

/** Whose records the database holds. */
export interface PersistMeta {
  userId: string
  schema: string
  savedAt: number
}

function metaMatches(meta: unknown, userId: string, schema: string): boolean {
  if (!meta || typeof meta !== "object") return false
  const value = meta as Partial<PersistMeta>
  return value.userId === userId && value.schema === schema
}

/** Resolves when the transaction ends, whichever way. Never rejects. */
function settled(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => resolve()
    transaction.onabort = () => resolve()
  })
}

export function createIdbPersistStore(getFactory: () => IDBFactory | null | undefined): DashboardPersistStore {
  let opening: Promise<IDBDatabase | null> | null = null

  const open = (): Promise<IDBDatabase | null> => {
    if (opening) return opening
    opening = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const factory = getFactory()
        if (!factory) {
          resolve(null)
          return
        }
        const request = factory.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(QUERIES)) db.createObjectStore(QUERIES)
          if (!db.objectStoreNames.contains(META)) db.createObjectStore(META)
        }
        request.onsuccess = () => {
          const db = request.result
          // Another tab upgrading the database: let it, and open again next time.
          db.onversionchange = () => {
            db.close()
            opening = null
          }
          resolve(db)
        }
        // A blocked open (another tab on an older version) waits for success or error.
        request.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    return opening
  }

  /** Runs `body` in one read-write transaction over both stores. Never throws or rejects. */
  const inTransaction = async (body: (queries: IDBObjectStore, meta: IDBObjectStore) => void): Promise<void> => {
    const db = await open()
    if (!db) return
    try {
      const transaction = db.transaction([QUERIES, META], "readwrite")
      const done = settled(transaction)
      try {
        body(transaction.objectStore(QUERIES), transaction.objectStore(META))
      } catch {
        try {
          transaction.abort()
        } catch {
          // Already finished.
        }
      }
      await done
    } catch {
      // Closed or blocked database: nothing is written.
    }
  }

  return {
    async load(userId, schema) {
      let records: PersistedRecord[] = []
      await inTransaction((queries, meta) => {
        const metaRequest = meta.get(META_KEY)
        metaRequest.onsuccess = () => {
          if (!metaMatches(metaRequest.result, userId, schema)) {
            // Another account's or another format's records: delete, never read.
            queries.clear()
            meta.clear()
            return
          }
          const all = queries.getAll()
          all.onsuccess = () => {
            records = Array.isArray(all.result) ? (all.result as PersistedRecord[]) : []
          }
        }
      })
      return records
    },

    async write(change: PersistWrite, stillCurrent) {
      if (!stillCurrent()) return
      await inTransaction((queries, meta) => {
        // Asked again here: the database may have been cleared while this write waited to open it.
        if (!stillCurrent()) return
        const metaRequest = meta.get(META_KEY)
        metaRequest.onsuccess = () => {
          if (!metaMatches(metaRequest.result, change.userId, change.schema)) queries.clear()
          const nextMeta: PersistMeta = { userId: change.userId, schema: change.schema, savedAt: change.savedAt }
          meta.put(nextMeta, META_KEY)
          change.deletes.forEach((id) => queries.delete(id))
          change.puts.forEach((record) => queries.put(record, record.id))
        }
      })
    },

    async clear() {
      await inTransaction((queries, meta) => {
        queries.clear()
        meta.clear()
      })
    },
  }
}

/** The browser's store. Without IndexedDB (server render, tests, blocked storage) it does nothing. */
export const dashboardPersistStore = createIdbPersistStore(() =>
  typeof indexedDB === "undefined" ? null : indexedDB
)
