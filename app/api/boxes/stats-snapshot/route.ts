import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { loadStatsSnapshot } from "@/lib/services/boxes/load-box-stats"
import { statsToday } from "@/lib/stats/box-stats-series"
import type { StatsSnapshotResponse } from "@/lib/stats/stats-snapshot"

/** A hard stop: a stats read that runs this long is not going to be charted. */
export const maxDuration = 30

/**
 * Everything the caller's stats figures are computed from, in one response:
 * the box tree and each box's daily value changes. The dashboard reads this
 * once and works out the whole collection, each box and each box card's
 * sparkline from it, so opening a box needs no request.
 *
 * `?have=<revision>&today=<YYYY-MM-DD>` are the revision and day of the
 * snapshot the caller already holds. When both are still current the answer is
 * `{ unchanged: true }` and nothing is read.
 *
 * Otherwise `{ snapshot }`, or `{ tooLarge: true }` for a collection past the
 * snapshot limits; the caller then uses `GET /api/boxes/[boxId]/stats` and
 * `POST /api/boxes/sparklines` instead.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const today = statsToday()
    // A snapshot built for another day ends on the wrong point, whatever its revision.
    const have = searchParams.get("today") === today ? searchParams.get("have") || null : null

    const result = await loadStatsSnapshot(supabase, user.id, { today, haveRevision: have })
    const payload: StatsSnapshotResponse =
      result.status === "ok"
        ? { snapshot: result.snapshot }
        : result.status === "unchanged"
          ? { unchanged: true }
          : { tooLarge: true }
    return NextResponse.json(payload)
  } catch (error: unknown) {
    console.error("Error loading stats snapshot:", error)
    return NextResponse.json({ error: "Failed to load stats snapshot" }, { status: 500 })
  }
}
