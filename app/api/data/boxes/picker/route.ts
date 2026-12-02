import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { getDataBackend } from "@/lib/data/backend"
import { getGraphPickerLevel } from "@/lib/data/boxes/neo4j"
import { INVALID_BOX_ID, isUuid } from "@/lib/data/boxes/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

const headers = { "Cache-Control": "private, no-store, max-age=0" }

/**
 * Neo4j mode's replacement for the box picker dialog's direct Supabase reads.
 * GET ?boxId=<uuid> (omit for the top level) -> { currentBox, childBoxes }.
 */
export async function GET(request: NextRequest) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const boxId = request.nextUrl.searchParams.get("boxId") || null
    if (boxId !== null && !isUuid(boxId)) {
      return NextResponse.json({ error: INVALID_BOX_ID }, { status: 400 })
    }

    await ensureGraphUser(user.id)
    const level = await getGraphPickerLevel(user.id, boxId)
    return NextResponse.json(level, { headers })
  } catch (error: unknown) {
    console.error("Error loading boxes for picker:", error)
    return NextResponse.json({ error: "Failed to load boxes" }, { status: 500 })
  }
}
