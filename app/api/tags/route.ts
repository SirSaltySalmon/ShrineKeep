import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { TAG_COLORS, type Tag, type TagColor } from "@/lib/types"
import { sortTagsByColorThenName } from "@/lib/utils"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { getDashboardData } from "@/lib/data/dashboard"
import { createGraphTag, deleteGraphTag, updateGraphTag } from "@/lib/data/tags/neo4j"
import {
  countSupabaseTags,
  deleteSupabaseTag,
  insertSupabaseTag,
  listSupabaseTags,
  updateSupabaseTagRow,
} from "@/lib/data/tags/supabase"
import { DUPLICATE_TAG_MESSAGE, INVALID_TAG_ID, isUuid, MAX_TAGS_PER_USER } from "@/lib/data/tags/types"

function isValidColor(c: string): c is TagColor {
  return (TAG_COLORS as readonly string[]).includes(c)
}

const limitReached = () =>
  NextResponse.json({ error: `Maximum ${MAX_TAGS_PER_USER} tags. Delete some in Settings > Tags.` }, { status: 400 })
const duplicateName = () => NextResponse.json({ error: DUPLICATE_TAG_MESSAGE }, { status: 400 })
const invalidId = () => NextResponse.json({ error: INVALID_TAG_ID }, { status: 400 })

/** GET: list current user's tags */
export async function GET() {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    if (getDataBackend() === "neo4j") {
      // The dashboard slice already serves this read on both backends; it calls ensureGraphUser.
      const tags = await getDashboardData(supabase as unknown as SupabaseClient).listTags(user.id)
      return NextResponse.json(sortTagsByColorThenName(tags as unknown as Tag[]))
    }
    const { data, error } = await listSupabaseTags(supabase as unknown as SupabaseClient, user.id)
    if (error) throw error
    return NextResponse.json(sortTagsByColorThenName(data ?? []))
  } catch (error) {
    console.error("Error listing tags:", error)
    return NextResponse.json({ error: "Failed to list tags" }, { status: 500 })
  }
}

/** POST: create a tag (enforces 256 limit) */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session
    const supabase = session.supabase as unknown as SupabaseClient
    const body = await request.json()
    const name = typeof body.name === "string" ? body.name.trim() : ""
    const color = typeof body.color === "string" && isValidColor(body.color) ? body.color : "blue"
    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 })
    }
    if (getDataBackend() === "neo4j") {
      await ensureGraphUser(user.id)
      const created = await createGraphTag(user.id, name, color, MAX_TAGS_PER_USER)
      if (created.status === "limit") return limitReached()
      if (created.status === "duplicate") return duplicateName()
      if (created.status !== "ok") throw new Error(`Unexpected tag create status: ${created.status}`)
      return NextResponse.json(created.tag)
    }
    const { count } = await countSupabaseTags(supabase, user.id)
    if ((count ?? 0) >= MAX_TAGS_PER_USER) {
      return limitReached()
    }
    const { data, error } = await insertSupabaseTag(supabase, user.id, name, color)
    if (error) {
      if (error.code === "23505") {
        return duplicateName()
      }
      throw error
    }
    return NextResponse.json(data)
  } catch (error) {
    console.error("Error creating tag:", error)
    return NextResponse.json({ error: "Failed to create tag" }, { status: 500 })
  }
}

/** PATCH: update a tag (name and/or color) */
export async function PATCH(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { user } = session
    const supabase = session.supabase as unknown as SupabaseClient
    const body = await request.json()
    const id = typeof body.id === "string" ? body.id : ""
    if (!id) {
      return NextResponse.json({ error: "Tag id is required" }, { status: 400 })
    }
    const updates: { name?: string; color?: TagColor } = {}
    if (typeof body.name === "string" && body.name.trim()) {
      updates.name = body.name.trim()
    }
    if (typeof body.color === "string" && isValidColor(body.color)) {
      updates.color = body.color
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "Provide name and/or color to update" }, { status: 400 })
    }
    if (getDataBackend() === "neo4j") {
      if (!isUuid(id)) return invalidId()
      await ensureGraphUser(user.id)
      const updated = await updateGraphTag(user.id, id, updates)
      if (updated.status === "duplicate") return duplicateName()
      // Not the user's tag: the Supabase path's `.single()` fails and this route answers 500.
      if (updated.status !== "ok") throw new Error(`Tag not updated: ${updated.status}`)
      return NextResponse.json(updated.tag)
    }
    const { data, error } = await updateSupabaseTagRow(supabase, user.id, id, updates)
    if (error) {
      if (error.code === "23505") {
        return duplicateName()
      }
      throw error
    }
    return NextResponse.json(data)
  } catch (error) {
    console.error("Error updating tag:", error)
    return NextResponse.json({ error: "Failed to update tag" }, { status: 500 })
  }
}

/**
 * DELETE ?id=<tag id>: delete one of the user's tags; its item links go with
 * it. Deleting an id the user does not own changes nothing and is not an
 * error, as with the settings page's direct Supabase delete: the answer says
 * whether a tag was removed.
 */
export async function DELETE(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const id = new URL(request.url).searchParams.get("id") ?? ""
    if (!isUuid(id)) return invalidId()
    const { user } = session
    if (getDataBackend() === "neo4j") {
      await ensureGraphUser(user.id)
      return NextResponse.json(await deleteGraphTag(user.id, id))
    }
    const { data, error } = await deleteSupabaseTag(session.supabase as unknown as SupabaseClient, user.id, id).select(
      "id"
    )
    if (error) throw error
    return NextResponse.json({ deleted: (data ?? []).length > 0 })
  } catch (error) {
    console.error("Error deleting tag:", error)
    return NextResponse.json({ error: "Failed to delete tag" }, { status: 500 })
  }
}
