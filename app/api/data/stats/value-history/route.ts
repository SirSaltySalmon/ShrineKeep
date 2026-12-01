import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { readJsonObject } from "@/lib/api/validation"
import { getDataBackend } from "@/lib/data/backend"
import { addGraphValuePoint, listGraphValueHistory } from "@/lib/data/stats/neo4j"
import { INVALID_ITEM_ID, isUuid, toIsoTimestamp, toStoredValue } from "@/lib/data/stats/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

/**
 * Neo4j mode's replacement for the value graph's direct `value_history` reads
 * and inserts. The user comes from the session; the item must be theirs.
 *
 * GET ?itemId=<uuid> -> ValueHistory[] (oldest first). An item that is not the
 *   caller's has no history to them, as under RLS.
 * POST { itemId, value, recordedAt? } -> { success: true }. 404 when the item is
 *   not the caller's (RLS rejects that insert); nothing is written.
 */
export async function GET(request: NextRequest) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const itemId = new URL(request.url).searchParams.get("itemId")
    if (!isUuid(itemId)) return NextResponse.json({ error: INVALID_ITEM_ID }, { status: 400 })

    await ensureGraphUser(user.id)
    return NextResponse.json(await listGraphValueHistory(user.id, itemId))
  } catch (error: unknown) {
    console.error("Error loading value history:", error)
    return NextResponse.json({ error: "Failed to load value history" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session

    const body = await readJsonObject(request)
    if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    const { itemId, value, recordedAt } = body
    if (!isUuid(itemId)) return NextResponse.json({ error: INVALID_ITEM_ID }, { status: 400 })
    const stored = typeof value === "number" ? toStoredValue(value) : null
    if (stored === null) return NextResponse.json({ error: "value must be a number below 100000000" }, { status: 400 })
    let iso: string | null = null
    if (recordedAt !== undefined && recordedAt !== null) {
      iso = toIsoTimestamp(recordedAt)
      if (!iso) return NextResponse.json({ error: "recordedAt must be a timestamp" }, { status: 400 })
    }

    await ensureGraphUser(user.id)
    const added = await addGraphValuePoint(user.id, itemId, stored, iso)
    if (!added) return NextResponse.json({ error: "Item not found" }, { status: 404 })
    return NextResponse.json({ success: true })
  } catch (error: unknown) {
    console.error("Error adding value record:", error)
    return NextResponse.json({ error: "Failed to add value record" }, { status: 500 })
  }
}
