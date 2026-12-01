import type { SupabaseClient } from "@supabase/supabase-js"
import { NextResponse, type NextRequest } from "next/server"
import { createGraphDashboard } from "@/lib/data/dashboard/neo4j"
import { createSupabaseDashboard } from "@/lib/data/dashboard/supabase"
import type { DashboardData } from "@/lib/data/dashboard/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createSupabaseServerClient } from "@/lib/supabase/server"

/**
 * EXPERIMENT ONLY (branch experiment/neo4j). Times the signed-in user's own
 * dashboard reads against both stores from wherever this function runs, so
 * the production path (browser to Vercel to store) can be measured without
 * switching the deployment to neo4j mode. Returns timings only, never rows.
 *
 *   GET ?run=neo4j|supabase&op=boxes|items|tags|root   one read, as a ported route would do it
 *   GET ?run=probe[&n=15]                              both stores, interleaved, from the server
 */
export const maxDuration = 60

type Backend = "supabase" | "neo4j"
type Op = "boxes" | "items" | "tags" | "root"
const OPS: Op[] = ["boxes", "items", "tags", "root"]

function runOp(data: DashboardData, userId: string, op: Op): Promise<unknown> {
  if (op === "boxes") return data.listFolderBoxes(userId, null)
  if (op === "items") return data.listFolderItems(userId, null, "")
  if (op === "tags") return data.listTags(userId)
  return data.loadRoot(userId)
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}

function summarize(samples: number[]): { p50: number; p95: number; min: number } {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { p50: round(at(0.5)), p95: round(at(0.95)), min: round(sorted[0]) }
}

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  await work()
  return performance.now() - started
}

export async function GET(request: NextRequest) {
  try {
    // Same first step as every ported route: the user comes from the Supabase session.
    const authStarted = performance.now()
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    const authMs = round(performance.now() - authStarted)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const params = request.nextUrl.searchParams
    const run = params.get("run") ?? "probe"
    const region = process.env.VERCEL_REGION ?? "not on Vercel"
    const stores: Record<Backend, DashboardData> = {
      supabase: createSupabaseDashboard(supabase as unknown as SupabaseClient),
      neo4j: createGraphDashboard(),
    }
    const headers = { "Cache-Control": "private, no-store" }

    if (run === "supabase" || run === "neo4j") {
      const op = (params.get("op") ?? "root") as Op
      if (OPS.indexOf(op) < 0) return NextResponse.json({ error: "Invalid op" }, { status: 400 })
      const storeMs = await timed(async () => {
        if (run === "neo4j") await ensureGraphUser(user.id)
        await runOp(stores[run], user.id, op)
      })
      return NextResponse.json({ run, op, region, authMs, storeMs: round(storeMs) }, { headers })
    }

    if (run !== "probe") return NextResponse.json({ error: "Invalid run" }, { status: 400 })
    const requested = Number(params.get("n") ?? 15)
    const n = Number.isInteger(requested) ? Math.min(30, Math.max(1, requested)) : 15
    // The first graph call on a cold function opens the connection; report it on its own.
    const firstNeo4jMs = await timed(async () => {
      await ensureGraphUser(user.id)
      await stores.neo4j.loadRoot(user.id)
    })
    const firstSupabaseMs = await timed(() => stores.supabase.loadRoot(user.id))
    const order: Backend[] = ["supabase", "neo4j"]
    const samples: Record<Backend, number[]> = { supabase: [], neo4j: [] }
    for (let round_ = 0; round_ < n + 2; round_++) {
      for (let offset = 0; offset < order.length; offset++) {
        const backend = order[(round_ + offset) % order.length]
        const ms = await timed(() => stores[backend].loadRoot(user.id))
        // Two warm-up rounds are not recorded.
        if (round_ >= 2) samples[backend].push(ms)
      }
    }
    return NextResponse.json(
      {
        run,
        region,
        authMs,
        n,
        first: { supabase: round(firstSupabaseMs), neo4j: round(firstNeo4jMs) },
        supabase: summarize(samples.supabase),
        neo4j: summarize(samples.neo4j),
      },
      { headers }
    )
  } catch (error) {
    console.error("Latency probe failed:", error)
    return NextResponse.json({ error: "Latency probe failed" }, { status: 500 })
  }
}
