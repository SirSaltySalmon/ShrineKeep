import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { getWishlistData } from "@/lib/data/wishlist"

/**
 * GET: the signed-in user's wishlist items with photos and tags, newest first,
 * in the rows the wishlist page's Supabase query returns. The user comes from
 * the session, never from the request; `getWishlistData` calls
 * `ensureGraphUser` before any graph query in neo4j mode.
 */
export async function GET() {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const rows = await getWishlistData(supabase).listWishlistItems(user.id)
    return NextResponse.json(rows, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    console.error("Error loading wishlist items:", error)
    return NextResponse.json({ error: "Failed to load wishlist" }, { status: 500 })
  }
}
