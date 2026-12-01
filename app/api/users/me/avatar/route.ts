import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { mirrorAvatarCleared } from "@/lib/data/account"

/**
 * DELETE /api/users/me/avatar
 * Clears the public avatar URL and detaches avatar_asset_id so GC collects the blob.
 */
export async function DELETE() {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user: authUser } = session
    if (getDataBackend() === "neo4j") await ensureGraphUser(authUser.id)
    const service = createSupabaseServiceClient()

    const { error: profileError } = await service
      .from("public_profiles")
      .update({ avatar_asset_id: null, updated_at: new Date().toISOString() })
      .eq("user_id", authUser.id)
    if (profileError) {
      console.error("Error detaching avatar asset:", profileError)
      // Neo4j mode mirrors both columns onto the User node; stop before the stores disagree.
      if (getDataBackend() === "neo4j") {
        return NextResponse.json({ error: "Failed to remove avatar" }, { status: 500 })
      }
    }

    const { error: userError } = await supabase
      .from("users")
      .update({ avatar_url: null, updated_at: new Date().toISOString() })
      .eq("id", authUser.id)
    if (userError) {
      console.error("Error clearing avatar url:", userError)
      return NextResponse.json({ error: "Failed to remove avatar" }, { status: 500 })
    }

    // Neo4j mode: the User node mirrors both columns. Postgres is already cleared; a failure here
    // returns 500 so the client retries, and clearing again is harmless.
    try {
      await mirrorAvatarCleared(authUser.id)
    } catch (graphError) {
      console.error("Error clearing graph avatar:", graphError)
      return NextResponse.json({ error: "Failed to remove avatar" }, { status: 500 })
    }

    return NextResponse.json({ success: true, deletedFromStorage: false })
  } catch (error) {
    console.error("Error removing avatar:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to remove avatar" },
      { status: 500 }
    )
  }
}
