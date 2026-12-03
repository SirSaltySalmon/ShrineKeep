import type { SupabaseClient } from "@supabase/supabase-js"
import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { GraphProfileMissingError } from "@/lib/graph/ensure-user"
import type { DashboardData } from "./types"
import { getDashboardData } from "./index"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID.test(value)
}

export function badRequest(message: string): Response {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * Shared shell for the `/api/data/dashboard/*` routes. The user comes from
 * the Supabase session, never from the request; `getDashboardData` calls
 * `ensureGraphUser` before any graph query in neo4j mode (and serves the same
 * rows from Supabase in supabase mode).
 */
export async function serveDashboardRead(
  label: string,
  work: (data: DashboardData, userId: string) => Promise<unknown>
): Promise<Response> {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const body = await work(getDashboardData(supabase as unknown as SupabaseClient), user.id)
    return NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    // A deleted account whose token has not expired yet: not signed in, rather than a server error.
    if (error instanceof GraphProfileMissingError) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    console.error(`Error loading dashboard ${label}:`, error)
    return NextResponse.json({ error: `Failed to load ${label}` }, { status: 500 })
  }
}
