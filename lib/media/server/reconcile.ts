import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  enqueueUnreferenced,
  graphOwnsStorage,
  graphReferencedAssets,
  type AssetRef,
} from "@/lib/data/rpc/neo4j/media_gc_graph"

/**
 * Daily reconcile (neo4j mode): page the `ready` item-photo assets older than
 * a day, ask the graph which it still references, and queue the rest.
 *
 * This catches what no release path queued: uploads never saved to an item,
 * a crash between a graph commit and its queue call, everything released
 * before `GRAPH_OWNS_STORAGE` was on. Queueing is not deleting: every queued
 * asset is checked against the graph again at claim time and quarantined once
 * before any file is removed.
 *
 * Two safety switches. Nothing runs without `graphOwnsStorage()` (the flag and
 * the cutover marker). And a circuit breaker: if one pass would queue more
 * than `maxRatio` of what it scanned and more than `minCount` assets, it queues
 * nothing and throws `ReconcileBreakerError` (a wrong or empty graph makes
 * every image look unreferenced).
 *
 * Each run starts at a random id and wraps around, so when the time budget
 * cannot cover every asset in one run, successive runs still reach all of them
 * (no cursor to keep between runs).
 */

export class ReconcileBreakerError extends Error {
  readonly scanned: number
  readonly unreferenced: number
  constructor(scanned: number, unreferenced: number) {
    super(`media reconcile aborted: ${unreferenced} of ${scanned} scanned assets look unreferenced`)
    this.name = "ReconcileBreakerError"
    this.scanned = scanned
    this.unreferenced = unreferenced
  }
}

export interface ReconcileOptions {
  /** Only assets created before this long ago (default one day). */
  minAgeMs?: number
  pageSize?: number
  /** Breaker: abort when more than this share of the scanned assets would be queued... */
  maxRatio?: number
  /** ...and more than this many. */
  minCount?: number
  /** Stop scanning after this long; what was scanned is still evaluated. */
  budgetMs?: number
  /** Only this account's assets (tests). */
  onlyOwner?: string
  /** Where the pass starts (default: a random id); it wraps around to it. */
  startAfter?: string
  now?: () => number
}

export interface ReconcileResult {
  skipped?: "graph_does_not_own_storage"
  scanned: number
  referenced: number
  queued: number
  /** False when the time budget ran out before the last page. */
  complete: boolean
}

const ENQUEUE_BATCH = 1000

export async function reconcileMediaAssets(
  service: SupabaseClient,
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  if (!(await graphOwnsStorage())) {
    return { skipped: "graph_does_not_own_storage", scanned: 0, referenced: 0, queued: 0, complete: true }
  }
  const now = options.now ?? Date.now
  const started = now()
  const pageSize = options.pageSize ?? 500
  const maxRatio = options.maxRatio ?? 0.02
  const minCount = options.minCount ?? 50
  const budgetMs = options.budgetMs ?? 20_000
  const cutoff = new Date(started - (options.minAgeMs ?? 24 * 60 * 60 * 1000)).toISOString()

  const start = (options.startAfter ?? randomUUID()).toLowerCase()
  // Two legs: (start, end], then [beginning, start].
  let wrapped = false
  let cursor: string | null = start
  let scanned = 0
  let complete = false
  const unreferenced: string[] = []
  while (now() - started < budgetMs) {
    let query = service
      .from("media_assets")
      .select("id, object_path")
      .eq("bucket", "item-photos")
      .eq("state", "ready")
      .lt("created_at", cutoff)
    if (options.onlyOwner) query = query.eq("owner_id", options.onlyOwner)
    if (cursor) query = query.gt("id", cursor)
    if (wrapped) query = query.lte("id", start)
    const page = await query.order("id", { ascending: true }).limit(pageSize)
    if (page.error) throw page.error
    const rows = (page.data ?? []) as Array<{ id: string; object_path: string }>
    if (rows.length > 0) {
      scanned += rows.length
      cursor = rows[rows.length - 1].id
      const refs: AssetRef[] = rows.map((row) => ({ id: row.id, objectPath: row.object_path }))
      const referenced = await graphReferencedAssets(refs)
      rows.forEach((row) => {
        if (!referenced.has(row.id.toLowerCase())) unreferenced.push(row.id)
      })
    }
    if (rows.length < pageSize) {
      if (wrapped) {
        complete = true
        break
      }
      wrapped = true
      cursor = null
    }
  }

  if (unreferenced.length > minCount && unreferenced.length > scanned * maxRatio) {
    throw new ReconcileBreakerError(scanned, unreferenced.length)
  }

  let queued = 0
  for (let index = 0; index < unreferenced.length; index += ENQUEUE_BATCH) {
    const outcomes = await enqueueUnreferenced(service, unreferenced.slice(index, index + ENQUEUE_BATCH))
    Object.keys(outcomes).forEach((id) => {
      if (outcomes[id] === "queued") queued++
    })
  }
  return { scanned, referenced: scanned - unreferenced.length, queued, complete }
}
