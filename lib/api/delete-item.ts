import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import { deleteGraphItems } from "@/lib/data/item-move/neo4j"
import { assertItemIds } from "@/lib/data/item-move/types"
import { releaseGraphPhotos } from "@/lib/data/media-release"
import { deleteSupabaseItems } from "@/lib/data/item-move/supabase"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { removeUnreferencedUnregisteredStorage } from "./photo-storage"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * Delete items (unified function for single or batch).
 * Deletes rows first. Unregistered blobs are removed only when no remaining
 * photo row references that storage_path. Registered assets are left for GC.
 * In neo4j mode no file is removed here: the released assets go on the GC
 * queue after the response (when `graphMayDeleteStorage()`), and the claim
 * decides against the graph. `deletedPhotos` is then always 0.
 */
export async function deleteItems(
  supabase: Supabase,
  userId: string,
  itemIds: string[]
): Promise<{ deletedPhotos: number; deletedCount: number }> {
  if (itemIds.length === 0) {
    return { deletedPhotos: 0, deletedCount: 0 }
  }

  if (getDataBackend() === "neo4j") {
    assertItemIds(itemIds)
    await ensureGraphUser(userId)
    // Ownership check, photo read and the delete (photos, history, tag links) in one statement.
    const { deletedCount, photos } = await deleteGraphItems(userId, itemIds)
    releaseGraphPhotos(userId, photos)
    return { deletedPhotos: 0, deletedCount }
  }

  const { deletedCount, photos } = await deleteSupabaseItems(supabase, userId, itemIds)

  const deletedFromStorage = await removeUnreferencedUnregisteredStorage(supabase, userId, photos)

  return { deletedPhotos: deletedFromStorage, deletedCount }
}
