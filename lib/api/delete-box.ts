import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getBackendRpc } from "@/lib/data/rpc"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { findGraphReferencedStoragePaths } from "@/lib/data/subtree/photo-references"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { removeUnreferencedUnregisteredStorage, type PhotoStorageRow } from "./photo-storage"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export type BoxDeleteMode = "delete-all" | "move-up"

export class BoxMutationError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message = code) {
    super(message)
    this.name = "BoxMutationError"
    this.code = code
    this.status = status
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function photoRows(value: unknown): PhotoStorageRow[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row) => {
    const photo = record(row)
    if (!photo || typeof photo.id !== "string") return []
    return [{
      id: photo.id,
      storage_path: typeof photo.storage_path === "string" ? photo.storage_path : null,
      asset_id: typeof photo.asset_id === "string" ? photo.asset_id : null,
    }]
  })
}

function isUserOwnedStoragePath(path: string, userId: string): boolean {
  const parts = path.split("/")
  return parts.length >= 2 && parts[0] === userId
}

/**
 * neo4j mode's version of `removeUnreferencedUnregisteredStorage`: the same
 * rules (unregistered photos only, the user's own folder only, keep a blob
 * another photo still references), with the references read from the graph,
 * since the Postgres `photos` table has none of this user's rows.
 */
async function removeUnreferencedGraphStorage(
  supabase: Supabase,
  userId: string,
  photos: PhotoStorageRow[]
): Promise<number> {
  const paths = Array.from(
    new Set(
      photos
        .filter((photo) => !photo.asset_id)
        .map((photo) => photo.storage_path)
        .filter((path): path is string => typeof path === "string" && path !== "" && isUserOwnedStoragePath(path, userId))
    )
  )
  if (paths.length === 0) return 0
  // The graph is a copy: Postgres may still reference these files. Keep them unless the graph owns storage.
  if (!graphMayDeleteStorage()) return 0
  let stillReferenced: Set<string>
  try {
    stillReferenced = await findGraphReferencedStoragePaths(userId, paths)
  } catch (error) {
    console.error("Error checking storage references:", error)
    return 0
  }
  const toRemove = paths.filter((path) => !stillReferenced.has(path))
  if (toRemove.length === 0) return 0
  const { error: storageError } = await supabase.storage.from("item-photos").remove(toRemove)
  if (!storageError) return toRemove.length
  console.error("Error deleting photos from storage:", storageError)
  return 0
}

/**
 * Delete boxes (unified function for single or batch).
 * Unbox, reparent, wishlist detach, and delete run in one locked RPC.
 */
export async function deleteBoxes(
  supabase: Supabase,
  userId: string,
  boxIds: string[],
  mode: BoxDeleteMode
): Promise<{ deletedCount: number }> {
  if (boxIds.length === 0) {
    return { deletedCount: 0 }
  }

  const uniqueIds = Array.from(new Set(boxIds))
  const graphMode = getDataBackend() === "neo4j"
  if (graphMode) await ensureGraphUser(userId)
  const service = createSupabaseServiceClient()
  const { data, error } = await getBackendRpc(service)("sharing_delete_boxes", {
    p_actor_id: userId,
    p_box_ids: uniqueIds,
    p_mode: mode,
  })
  if (error) throw error

  const envelope = record(data)
  if (envelope?.ok === true) {
    const payload = record(envelope.data)
    const deletedCount = payload?.deletedCount
    if (!payload || typeof deletedCount !== "number" || !Number.isSafeInteger(deletedCount) || deletedCount < 0) {
      throw new BoxMutationError("temporarily_unavailable", 503)
    }
    if (mode === "delete-all") {
      const photos = photoRows(payload.photos)
      if (graphMode) await removeUnreferencedGraphStorage(supabase, userId, photos)
      else await removeUnreferencedUnregisteredStorage(supabase, userId, photos)
    }
    // move-up keeps photo rows on surviving items; do not eager-delete those blobs.
    return { deletedCount }
  }

  const failure = record(envelope?.error)
  const code = typeof failure?.code === "string" ? failure.code : "temporarily_unavailable"
  const status = typeof failure?.status === "number" ? failure.status : 503
  throw new BoxMutationError(code, status)
}
