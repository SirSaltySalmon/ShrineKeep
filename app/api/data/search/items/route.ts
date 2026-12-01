import type { SupabaseClient } from "@supabase/supabase-js"
import { NextResponse, type NextRequest } from "next/server"
import { getSearchData, SearchTermRejectedError } from "@/lib/data/search"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"

/**
 * Longer terms are refused before touching the session or the database. A
 * deliberate bound the direct PostgREST query does not have (its only limit is
 * the URL length); far above anything typed into the search box.
 */
const MAX_SEARCH_TERM_LENGTH = 1000

/**
 * GET ?q=<term>: the signed-in user's owned, non-wishlist items whose name or
 * description matches the term as the search page's PostgREST query does, with
 * photos and tags, by position. No `q` (or a blank one) returns all of them.
 * The user comes from the Supabase session, never from the request;
 * `getSearchData` calls `ensureGraphUser` first in neo4j mode.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  if (params.getAll("q").length > 1) return badRequest("Invalid search")
  const term = (params.get("q") ?? "").trim()
  if (term.length > MAX_SEARCH_TERM_LENGTH) return badRequest("Search term too long")

  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const items = await getSearchData(supabase as unknown as SupabaseClient).searchItems(user.id, term)
    return NextResponse.json(items, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    // Terms PostgREST cannot parse: its own 400 in supabase mode, the emulation's in neo4j mode.
    if (error instanceof SearchTermRejectedError || isPostgrestParseError(error)) return badRequest("Invalid search")
    console.error("Error searching items:", error)
    return NextResponse.json({ error: "Failed to search items" }, { status: 500 })
  }
}

function badRequest(message: string): Response {
  return NextResponse.json({ error: message }, { status: 400 })
}

function isPostgrestParseError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "PGRST100"
}
