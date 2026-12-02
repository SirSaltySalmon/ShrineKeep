import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { readJsonObject } from "@/lib/api/validation"
import { getDataBackend } from "@/lib/data/backend"
import { updateGraphBoxIdentity } from "@/lib/data/boxes/neo4j"
import { INVALID_BOX_ID, isUuid } from "@/lib/data/boxes/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

type Context = { params: Promise<{ boxId: string }> }

/**
 * Neo4j mode's replacement for the box dialog's direct
 * `.from("boxes").update({ name, description })`.
 * PATCH body: { name: string, description: string | null } -> { success: true, updated }.
 * Like the direct update, a box that is not the caller's is left alone (`updated: false`).
 */
export async function PATCH(request: NextRequest, context: Context) {
  if (getDataBackend() !== "neo4j") return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session

    const { boxId } = await context.params
    if (!isUuid(boxId)) return NextResponse.json({ error: INVALID_BOX_ID }, { status: 400 })

    const body = await readJsonObject(request)
    if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    const { name, description } = body
    if (typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 })
    }
    if (description !== undefined && description !== null && typeof description !== "string") {
      return NextResponse.json({ error: "description must be a string or null" }, { status: 400 })
    }

    await ensureGraphUser(user.id)
    const updated = await updateGraphBoxIdentity(user.id, boxId, {
      name,
      description: (description as string | null | undefined) ?? null,
    })
    return NextResponse.json({ success: true, updated })
  } catch (error: unknown) {
    console.error("Error updating box:", error)
    return NextResponse.json({ error: "Failed to save box" }, { status: 500 })
  }
}
