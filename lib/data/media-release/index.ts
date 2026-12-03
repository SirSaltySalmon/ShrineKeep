import type { SupabaseClient } from "@supabase/supabase-js"
import { after } from "next/server"
import { graphMayDeleteStorage } from "@/lib/data/backend"
import { queueAssetsIfUnreferencedInGraph } from "@/lib/data/rpc/neo4j/media_gc_graph"
import { readRows } from "@/lib/graph/tx"
import { isUuid, mediaServiceClient } from "@/lib/data/rpc/neo4j/media_shared"

/**
 * neo4j mode: a graph write that removed or replaced photos hands what it
 * released here, and the assets nothing references any more go on the GC
 * queue. The queue is a work list, never a verdict: the claim checks the
 * graph again before any file is deleted. This module never deletes a file.
 *
 * Runs after the response (`after()` from `next/server`) and never fails or
 * delays the user's request: an error is logged and left to the daily
 * reconcile pass, which queues every `ready` asset the graph does not
 * reference.
 */

/** A photo the graph no longer holds (or holds with another asset). */
export interface ReleasedGraphPhoto {
  asset_id?: string | null
  storage_path?: string | null
}

/** Runs a release task. The default hands it to `after()`; tests inject one they can await. */
export type MediaReleaseScheduler = (task: () => Promise<void>) => void

function defaultScheduler(task: () => Promise<void>): void {
  try {
    after(task)
  } catch {
    // Outside a request (a script, a test without a scheduler): run it now, still detached from the caller.
    void task()
  }
}

let scheduler: MediaReleaseScheduler = defaultScheduler

/** Replace the scheduler (tests); `null` restores `after()`. */
export function setMediaReleaseScheduler(next: MediaReleaseScheduler | null): void {
  scheduler = next ?? defaultScheduler
}

export interface MediaReleaseDeps {
  service?: () => Promise<SupabaseClient>
}

/** The user's own item-photo folder, as every attach path requires (`<owner>/...`, no `..`). */
function isOwnedPath(path: string, userId: string): boolean {
  return path.startsWith(`${userId}/`) && path.length > userId.length + 1 && path.indexOf("..") < 0
}

export interface OwnedAsset {
  id: string
  object_path: string
}

/**
 * Of the released photos, the assets `userId` owns: registered ids checked
 * against the registry, and owner-prefixed paths with no id resolved to the
 * item-photo asset registered at that path. Another owner's asset is dropped
 * (a pasted or copied photo never makes this user release it).
 */
export async function resolveOwnedAssets(
  service: SupabaseClient,
  userId: string,
  photos: ReleasedGraphPhoto[]
): Promise<OwnedAsset[]> {
  const owner = userId.toLowerCase()
  const ids = new Set<string>()
  const paths = new Set<string>()
  photos.forEach((photo) => {
    if (isUuid(photo.asset_id)) ids.add(photo.asset_id.toLowerCase())
    else if (typeof photo.storage_path === "string" && isOwnedPath(photo.storage_path, owner))
      paths.add(photo.storage_path)
  })
  const owned: Record<string, OwnedAsset> = {}
  const keep = (rows: unknown) =>
    ((rows as OwnedAsset[] | null) ?? []).forEach((row) => {
      owned[row.id.toLowerCase()] = { id: row.id.toLowerCase(), object_path: row.object_path }
    })
  if (ids.size > 0) {
    const { data, error } = await service
      .from("media_assets")
      .select("id, object_path")
      .eq("owner_id", owner)
      .in("id", Array.from(ids))
    if (error) throw error
    keep(data)
  }
  if (paths.size > 0) {
    const { data, error } = await service
      .from("media_assets")
      .select("id, object_path")
      .eq("owner_id", owner)
      .eq("bucket", "item-photos")
      .in("object_path", Array.from(paths))
    if (error) throw error
    keep(data)
  }
  return Object.keys(owned).map((id) => owned[id])
}

/**
 * Of `paths`, those one of the user's graph photos still uses. A photo may
 * name a file by path alone (a Postgres paste, an import, an edit that
 * cleared the id), which the id check in the queue misses; the claim checks
 * both again before deleting anything.
 */
async function pathsStillUsed(userId: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo)
     WHERE p.storage_path IN $paths
     RETURN DISTINCT p.storage_path AS path`,
    { userId, paths }
  )
  return new Set(rows.map((row) => row.path as string))
}

/**
 * Queue the assets `photos` released, once the response is sent. Call it after
 * the graph write that released them has committed. Does nothing unless
 * `graphMayDeleteStorage()`.
 */
export function releaseGraphPhotos(userId: string, photos: ReleasedGraphPhoto[], deps: MediaReleaseDeps = {}): void {
  if (!graphMayDeleteStorage()) return
  const relevant = photos.filter(
    (photo) => isUuid(photo.asset_id) || (typeof photo.storage_path === "string" && photo.storage_path !== "")
  )
  if (relevant.length === 0) return
  const task = async () => {
    try {
      const service = await (deps.service ?? mediaServiceClient)()
      const assets = await resolveOwnedAssets(service, userId, relevant)
      const used = await pathsStillUsed(
        userId.toLowerCase(),
        assets.map((asset) => asset.object_path)
      )
      const ids = assets.filter((asset) => !used.has(asset.object_path)).map((asset) => asset.id)
      if (ids.length === 0) return
      await queueAssetsIfUnreferencedInGraph(ids, service)
    } catch (error) {
      // The daily reconcile queues what this missed.
      console.error("media release: could not queue released assets:", error instanceof Error ? error.message : error)
    }
  }
  try {
    scheduler(task)
  } catch (error) {
    console.error("media release: could not schedule:", error instanceof Error ? error.message : error)
  }
}
