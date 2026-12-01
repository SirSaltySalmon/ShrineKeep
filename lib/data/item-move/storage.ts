import type { createSupabaseServerClient } from "@/lib/supabase/server"
import type { PhotoStorageRow } from "@/lib/api/photo-storage"
import { graphMayDeleteStorage } from "@/lib/data/backend"
import { findGraphReferencedStoragePaths } from "@/lib/data/subtree/photo-references"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

function isUserOwnedStoragePath(path: string, userId: string): boolean {
  const parts = path.split("/")
  return parts.length >= 2 && parts[0] === userId
}

/**
 * neo4j mode's `removeUnreferencedUnregisteredStorage`, run after the photos'
 * items are gone from the graph: the same rules (unregistered photos only, the
 * user's own folder only, keep a file another photo still references), with
 * the references read from the graph. Returns how many files were removed.
 *
 * Removes nothing unless `graphMayDeleteStorage()`: the graph is a copy of
 * Postgres, which may still reference these files.
 */
export async function removeUnreferencedGraphStorage(
  supabase: Supabase,
  userId: string,
  photos: PhotoStorageRow[]
): Promise<number> {
  if (!graphMayDeleteStorage()) return 0
  const paths = Array.from(
    new Set(
      photos
        .filter((photo) => !photo.asset_id)
        .map((photo) => photo.storage_path)
        .filter((path): path is string => typeof path === "string" && path !== "" && isUserOwnedStoragePath(path, userId))
    )
  )
  if (paths.length === 0) return 0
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
