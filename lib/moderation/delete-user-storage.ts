import type { SupabaseClient } from "@supabase/supabase-js"
import { runMediaGc } from "@/lib/media/server/gc-worker"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { getDataBackend } from "@/lib/data/backend"
import { graphOwnsStorage } from "@/lib/data/rpc/neo4j/media_gc_graph"
import { LOCK_AND_BUMP_OWNER, writeRows } from "@/lib/graph/tx"

function envelope(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Neo4j mode, storage purge of a live account: detach the owner's graph photos
 * from their stored files (`asset_id` and `storage_path` cleared), as
 * `media_queue_owner_purge` does to Postgres `photos`, so the GC claim no
 * longer sees them as referenced. One locked statement. Returns how many
 * photos were detached (0 when the account has no graph node).
 */
export async function detachGraphPhotos(userId: string): Promise<number> {
  const rows = await writeRows(
    `${LOCK_AND_BUMP_OWNER}
     OPTIONAL MATCH (item:Item {user_id: owner.id})-[:HAS_PHOTO]->(photo:Photo)
     WHERE photo.asset_id IS NOT NULL OR photo.storage_path IS NOT NULL
     SET photo.asset_id = null, photo.storage_path = null
     RETURN count(photo) AS detached`,
    { userId: userId.toLowerCase() }
  )
  return rows.length === 0 ? 0 : Number(rows[0].detached)
}

const DRAIN_BUDGET_MS = 20_000
const BATCH_LIMIT = 10

/**
 * Queue the owner's registered assets for GC and drain as many as the time budget allows.
 * Does not recursively delete Storage prefixes; the worker owns blob removal.
 *
 * The worker's dependencies are always routed (`getBackendRpc`): in neo4j mode
 * every claim is checked against the graph, so an asset another account's
 * graph photo still references (a copy) is released, never deleted. In neo4j
 * mode the drain is scoped to this owner (`p_only_owner`); supabase mode calls
 * the existing `media_claim_gc`, unchanged. Call after the account's graph
 * data is gone (or its photos detached), or the graph keeps the files alive.
 *
 * In neo4j mode nothing is queued or deleted unless `graphOwnsStorage()` (the flag and the cutover marker)
 * allows it; the result then says `skipped: true`. (The claim handler also
 * requires the cutover marker before it hands out anything.)
 */
export async function deleteUserStorage(
  supabase: SupabaseClient,
  userId: string
): Promise<{ itemPhotosDeleted: number; avatarsDeleted: number; skipped?: true }> {
  const neo4j = getDataBackend() === "neo4j"
  if (neo4j && !(await graphOwnsStorage())) {
    return { itemPhotosDeleted: 0, avatarsDeleted: 0, skipped: true }
  }
  const queued = await supabase.rpc("media_queue_owner_purge", { p_owner_id: userId })
  if (queued.error) throw new Error(`media_queue_owner_purge: ${queued.error.message}`)
  const data = envelope(envelope(queued.data)?.data)
  const itemQueued = typeof data?.itemPhotosQueued === "number" ? data.itemPhotosQueued : 0
  const avatarQueued = typeof data?.avatarsQueued === "number" ? data.avatarsQueued : 0

  const deps = createMediaGcDependencies(supabase as never)
  const options = neo4j ? { limit: BATCH_LIMIT, onlyOwner: userId.toLowerCase() } : {}
  const started = Date.now()
  let deleted = 0
  while (Date.now() - started < DRAIN_BUDGET_MS) {
    const batch = await runMediaGc(deps, undefined, options)
    deleted += batch.deleted
    // `examined` counts claims the graph held back (released or quarantined) too.
    if ((batch.examined ?? batch.claimed) === 0) break
  }

  return {
    itemPhotosDeleted: itemQueued > 0 ? Math.min(deleted, itemQueued) : deleted,
    avatarsDeleted: avatarQueued,
  }
}
