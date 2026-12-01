import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { validateItemsBelongToUser } from "@/lib/api/validation"
import type { PhotoStorageRow } from "@/lib/api/photo-storage"
import { ITEMS_NOT_OWNED, type DeletedItems } from "./types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * The move as it has always run through PostgREST. RLS and the
 * `guard_item_targets` trigger enforce ownership of the items and the target.
 */
export async function moveSupabaseItems(
  supabase: Supabase,
  userId: string,
  itemIds: string[],
  targetBoxId: string | null
): Promise<{ movedCount: number }> {
  // For batch operations, validate ownership for better error messages
  // For single operations, RLS handles security, but validation gives clearer errors
  if (itemIds.length > 1) {
    const validItemIds = await validateItemsBelongToUser(supabase, userId, itemIds)
    if (validItemIds.size !== itemIds.length) {
      throw new Error(ITEMS_NOT_OWNED)
    }
  }

  // Batch update all items to target box
  const { error: updateError } = await supabase
    .from("items")
    .update({ box_id: targetBoxId })
    .in("id", itemIds)
    .eq("user_id", userId)

  if (updateError) throw updateError

  return { movedCount: itemIds.length }
}

/** The delete as it has always run through PostgREST: ownership check, photo read, item delete (photos, tags and history cascade). */
export async function deleteSupabaseItems(
  supabase: Supabase,
  userId: string,
  itemIds: string[]
): Promise<DeletedItems> {
  const validItemIds = await validateItemsBelongToUser(supabase, userId, itemIds)
  if (validItemIds.size !== itemIds.length) {
    throw new Error(ITEMS_NOT_OWNED)
  }

  const { data: allPhotos, error: photosError } = await supabase
    .from("photos")
    .select("id, storage_path, item_id, asset_id")
    .in("item_id", itemIds)

  if (photosError) {
    console.error("Error fetching photos:", photosError)
  }

  const { error: deleteError } = await supabase
    .from("items")
    .delete()
    .in("id", itemIds)
    .eq("user_id", userId)

  if (deleteError) throw deleteError

  return { deletedCount: itemIds.length, photos: (allPhotos ?? []) as PhotoStorageRow[] }
}
