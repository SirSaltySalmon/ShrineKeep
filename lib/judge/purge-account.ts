import type { SupabaseClient } from "@supabase/supabase-js"
import { purgeAccountGraph } from "@/lib/data/account"
import { deleteUserStorage } from "@/lib/moderation/delete-user-storage"

/**
 * Purge one deleted (or about to be deleted) account: its graph, then its
 * storage, then its row in `sandbox_purge_queue`.
 *
 * The order matters. The graph goes first so the account stops being served
 * (public pages, shared boxes) and its photos stop referencing their files;
 * storage second, because in neo4j mode the GC asks the graph whether a file
 * is still referenced. The queue row is the durable record that this work is
 * owed: it is removed only when both steps ran, and kept when the storage
 * step was skipped (neo4j mode before `GRAPH_OWNS_STORAGE`), so the files are
 * purged on a later sweep once the graph owns storage.
 *
 * Every step is idempotent; a failure leaves the row for the next sweep.
 */
export type PurgeAccountStep = "graph" | "storage" | "queue"

export class AccountPurgeError extends Error {
  readonly step: PurgeAccountStep
  readonly original: unknown

  constructor(step: PurgeAccountStep, cause: unknown) {
    super(cause instanceof Error ? cause.message : `Account purge failed at the ${step} step`)
    this.name = "AccountPurgeError"
    this.step = step
    this.original = cause
  }
}

export type StorageCounts = { itemPhotosDeleted: number; avatarsDeleted: number; skipped?: true }

export interface PurgeAccountDeps {
  /** Service-role client: storage purge and the queue table (RLS has no policies). */
  service: SupabaseClient
  purgeGraph?: (userId: string) => Promise<void>
  deleteStorage?: (service: SupabaseClient, userId: string) => Promise<StorageCounts>
  /** Skip the queue step: the account is not deleted yet, so it has no row (the ban route). */
  leaveQueueRow?: boolean
}

export interface PurgeAccountOutcome {
  itemPhotosDeleted: number
  avatarsDeleted: number
  storageSkipped: boolean
  /** False when the storage step was skipped: the row stays (marked `graph_purged_at`) for a later sweep. */
  queueRowDeleted: boolean
}

export async function purgeQueuedAccount(userId: string, deps: PurgeAccountDeps): Promise<PurgeAccountOutcome> {
  const purgeGraph = deps.purgeGraph ?? purgeAccountGraph
  const deleteStorage = deps.deleteStorage ?? deleteUserStorage

  try {
    await purgeGraph(userId)
  } catch (cause) {
    throw new AccountPurgeError("graph", cause)
  }

  let counts: StorageCounts
  try {
    counts = await deleteStorage(deps.service, userId)
  } catch (cause) {
    throw new AccountPurgeError("storage", cause)
  }
  const storageSkipped = counts.skipped === true

  if (deps.leaveQueueRow) {
    return {
      itemPhotosDeleted: counts.itemPhotosDeleted,
      avatarsDeleted: counts.avatarsDeleted,
      storageSkipped,
      queueRowDeleted: false,
    }
  }
  const queue = deps.service.from("sandbox_purge_queue")
  const { error } = storageSkipped
    ? // Kept for the storage step; a sweep that cannot purge storage passes it by from now on.
      await queue
        .update({ graph_purged_at: new Date().toISOString() })
        .eq("user_id", userId)
        .is("graph_purged_at", null)
    : await queue.delete().eq("user_id", userId)
  if (error) throw new AccountPurgeError("queue", new Error(error.message))

  return {
    itemPhotosDeleted: counts.itemPhotosDeleted,
    avatarsDeleted: counts.avatarsDeleted,
    storageSkipped,
    queueRowDeleted: !storageSkipped,
  }
}

export type PurgeQueueRow = { user_id: string; enqueued_at: string }

/**
 * One page of `sandbox_purge_queue`, oldest first, strictly after `after`
 * (keyset on `enqueued_at, user_id`), so rows a sweep keeps or fails on do
 * not hold up the rows behind them.
 *
 * `graphPendingOnly`: only rows whose graph was not purged yet. A sweep that
 * cannot purge storage (neo4j mode before `GRAPH_OWNS_STORAGE`) has nothing
 * left to do for the others. `onlyUserIds` narrows the page (tests on the
 * shared database).
 */
export async function readPurgeQueuePage(
  service: SupabaseClient,
  after: PurgeQueueRow | null,
  limit: number,
  options: { graphPendingOnly?: boolean; onlyUserIds?: string[] } = {}
): Promise<PurgeQueueRow[]> {
  let query = service
    .from("sandbox_purge_queue")
    .select("user_id, enqueued_at")
    .order("enqueued_at", { ascending: true })
    .order("user_id", { ascending: true })
    .limit(limit)
  if (options.graphPendingOnly) query = query.is("graph_purged_at", null)
  if (options.onlyUserIds) query = query.in("user_id", options.onlyUserIds)
  if (after) {
    query = query.or(
      `enqueued_at.gt."${after.enqueued_at}",and(enqueued_at.eq."${after.enqueued_at}",user_id.gt.${after.user_id})`
    )
  }
  const { data, error } = await query
  if (error) throw new Error(`sandbox_purge_queue: ${error.message}`)
  return (data ?? []) as PurgeQueueRow[]
}
