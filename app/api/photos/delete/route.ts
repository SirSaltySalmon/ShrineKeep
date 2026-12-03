import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { deletePhotoRowsAndUnreferencedStorage } from "@/lib/api/photo-storage"
import { releaseGraphPhotos } from "@/lib/data/media-release"
import { getDataBackend } from "@/lib/data/backend"
import { deleteGraphPhoto } from "@/lib/data/item-edit/neo4j"
import { isUuid } from "@/lib/data/item-edit/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

/**
 * Delete a single photo. Rows are removed first. Unregistered blobs are
 * deleted only when unreferenced; registered assets are left for media GC.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const { photoId } = (await request.json()) as { photoId: string }

    if (!photoId) {
      return NextResponse.json({ error: "photoId is required" }, { status: 400 })
    }

    if (getDataBackend() === "neo4j") {
      if (!isUuid(photoId)) {
        return NextResponse.json({ error: "Invalid photo id" }, { status: 400 })
      }
      await ensureGraphUser(user.id)
      // Anchored on the user: another user's photo is "not found", as RLS makes it in Postgres.
      const deleted = await deleteGraphPhoto(user.id, photoId)
      if (!deleted) {
        return NextResponse.json({ error: "Photo not found" }, { status: 404 })
      }
      // No file is removed here: its asset goes on the GC queue after the response (when the graph owns storage).
      releaseGraphPhotos(user.id, [deleted])
      return NextResponse.json({ success: true, deletedFromStorage: false })
    }

    const { data: photo, error: photoError } = await supabase
      .from("photos")
      .select("id, storage_path, asset_id, item_id, items!inner(id, user_id)")
      .eq("id", photoId)
      .single()

    if (photoError || !photo) {
      return NextResponse.json({ error: "Photo not found" }, { status: 404 })
    }

    const joined = (photo as { items?: { id: string; user_id: string } | { id: string; user_id: string }[] | null })
      .items
    const item = Array.isArray(joined) ? (joined[0] ?? null) : (joined ?? null)
    if (!item || item.user_id !== user.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 403 })
    }

    const result = await deletePhotoRowsAndUnreferencedStorage(supabase, user.id, [
      {
        id: photo.id,
        storage_path: photo.storage_path ?? null,
        asset_id: "asset_id" in photo ? (photo.asset_id as string | null) : null,
      },
    ])

    return NextResponse.json({
      success: true,
      deletedFromStorage: result.deletedFromStorage > 0,
    })
  } catch (error: unknown) {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "object" && error !== null && "message" in error
          ? String((error as { message: unknown }).message)
          : "Failed to delete photo"

    console.error("Error deleting photo:", message, error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
