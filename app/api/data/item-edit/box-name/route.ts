import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { getDataBackend } from "@/lib/data/backend"
import { getGraphOwnedBoxName } from "@/lib/data/item-edit/neo4j"
import { isUuid } from "@/lib/data/item-edit/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

const headers = { "Cache-Control": "private, no-store, max-age=0" }

/**
 * Neo4j mode's replacement for the item dialog's direct read of the wishlist
 * target box name. GET ?box=<uuid> -> { name } (null when the box is not the user's).
 */
export async function GET(request: NextRequest) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const boxId = request.nextUrl.searchParams.get("box")
    if (!isUuid(boxId)) return NextResponse.json({ error: "Invalid box id" }, { status: 400 })

    await ensureGraphUser(user.id)
    const name = await getGraphOwnedBoxName(user.id, boxId)
    return NextResponse.json({ name }, { headers })
  } catch (error: unknown) {
    console.error("Error loading box name:", error)
    return NextResponse.json({ error: "Failed to load box name" }, { status: 500 })
  }
}
