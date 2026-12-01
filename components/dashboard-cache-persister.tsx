"use client"

import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  createDashboardPersistWriter,
  PERSIST_SCHEMA,
  restore,
  settle,
  type PersistedRecord,
} from "@/lib/query/persist/dashboard-persist"
import { dashboardPersistStore } from "@/lib/query/persist/idb-store"
import { persistEpoch } from "@/lib/query/persist/clear"

/** The one read of the kept records for this page load, shared by every mount. */
interface PendingRestore {
  userId: string
  epoch: number
  records: PersistedRecord[] | null
  promise: Promise<PersistedRecord[]>
  applied: boolean
}

let pending: PendingRestore | null = null

/**
 * Starts reading the kept records, once per user and clear epoch. It is started while the
 * first render runs, so the read overlaps hydration and the records are usually there by
 * the time the dashboard's queries start: the snapshot can then be revalidated with the
 * revision it already holds instead of read in full.
 */
function startRestoreRead(userId: string): PendingRestore | null {
  if (typeof window === "undefined" || !userId) return null
  const epoch = persistEpoch()
  if (pending && pending.userId === userId && pending.epoch === epoch) return pending
  const entry: PendingRestore = {
    userId,
    epoch,
    records: null,
    applied: false,
    promise: settle(() => dashboardPersistStore.load(userId, PERSIST_SCHEMA), [] as PersistedRecord[]),
  }
  entry.promise.then((records) => {
    entry.records = records
  })
  pending = entry
  return entry
}

/**
 * Keeps the opened folders' items and wishlists, and the stats snapshot, across reloads
 * (see `lib/query/persist/dashboard-persist.ts`). On mount it puts the kept records into
 * the cache; then it writes the kept queries that change, at most once a second, and
 * once more when the page is hidden or left. Renders nothing.
 *
 * Mount it before the dashboard in the tree: effects run in tree order, so records that
 * are already read are restored before the dashboard's queries start fetching.
 */
export default function DashboardCachePersister({ userId }: { userId: string }) {
  const queryClient = useQueryClient()
  // Started during render on purpose, so the read runs while the rest of the page hydrates.
  useState(() => startRestoreRead(userId))

  useEffect(() => {
    const read = startRestoreRead(userId)
    if (!read) return
    const writer = createDashboardPersistWriter({
      client: queryClient,
      store: dashboardPersistStore,
      userId,
      epoch: persistEpoch,
    })
    let active = true

    const apply = (records: PersistedRecord[]) => {
      if (!active || read.applied || writer.stopped()) return
      read.applied = true
      writer.quietly(() => restore(queryClient, records, { userId, now: Date.now() }))
    }
    // Applied in this effect when the read has finished, so before the dashboard's queries fetch.
    if (read.records) apply(read.records)
    else void read.promise.then(apply)

    const stop = writer.start()
    const flushNow = () => {
      void writer.flush()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushNow()
    }
    window.addEventListener("pagehide", flushNow)
    document.addEventListener("visibilitychange", onVisibilityChange)

    return () => {
      active = false
      window.removeEventListener("pagehide", flushNow)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      stop()
      flushNow()
    }
  }, [queryClient, userId])

  return null
}
