import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getSubtreeData } from "@/lib/data/subtree"

/**
 * Get all descendant boxes and all items in the subtree for given root box ids.
 * Body: { rootIds: string[] }. Returns { boxes: Box[], items: Item[] } for building BoxCopyPayload client-side.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json()) as { rootIds?: string[] }
    const rootIds = body.rootIds ?? []

    if (rootIds.length === 0) {
      return NextResponse.json({ error: "rootIds array is required" }, { status: 400 })
    }

    const { boxes, items } = await getSubtreeData(supabase).loadSubtree(user.id, rootIds)
    return NextResponse.json({ boxes, items })
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch subtree"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
