import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { readJsonObject } from "@/lib/api/validation"
import { getDataBackend } from "@/lib/data/backend"
import { deleteGraphValuePoint, updateGraphValuePointDate } from "@/lib/data/stats/neo4j"
import { INVALID_VALUE_POINT_ID, isUuid, toIsoTimestamp } from "@/lib/data/stats/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

type Context = { params: Promise<{ pointId: string }> }

/**
 * Neo4j mode's replacement for the value graph's direct
 * `.from("value_history").update({ recorded_at }).eq("id", ...)` and
 * `.delete().eq("id", ...)`. The user comes from the session and the point must
 * belong to one of their items. Like the direct calls under RLS, a point that
 * is not the caller's is left alone without an error (`changed: false`).
 *
 * PATCH { recordedAt } -> { success: true, changed }
 * DELETE -> { success: true, changed }
 */
export async function PATCH(request: NextRequest, context: Context) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session

    const { pointId } = await context.params
    if (!isUuid(pointId)) return NextResponse.json({ error: INVALID_VALUE_POINT_ID }, { status: 400 })

    const body = await readJsonObject(request)
    if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    const iso = toIsoTimestamp(body.recordedAt)
    if (!iso) return NextResponse.json({ error: "recordedAt must be a timestamp" }, { status: 400 })

    await ensureGraphUser(user.id)
    const changed = await updateGraphValuePointDate(user.id, pointId, iso)
    return NextResponse.json({ success: true, changed })
  } catch (error: unknown) {
    console.error("Error updating value record:", error)
    return NextResponse.json({ error: "Failed to update value record" }, { status: 500 })
  }
}

export async function DELETE(_request: NextRequest, context: Context) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session

    const { pointId } = await context.params
    if (!isUuid(pointId)) return NextResponse.json({ error: INVALID_VALUE_POINT_ID }, { status: 400 })

    await ensureGraphUser(user.id)
    const changed = await deleteGraphValuePoint(user.id, pointId)
    return NextResponse.json({ success: true, changed })
  } catch (error: unknown) {
    console.error("Error deleting value record:", error)
    return NextResponse.json({ error: "Failed to delete value record" }, { status: 500 })
  }
}
