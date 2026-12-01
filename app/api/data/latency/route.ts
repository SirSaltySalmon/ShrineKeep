import type { SupabaseClient } from "@supabase/supabase-js"
import { NextResponse, type NextRequest } from "next/server"
import { createGraphDashboard } from "@/lib/data/dashboard/neo4j"
import { createSupabaseDashboard } from "@/lib/data/dashboard/supabase"
import type { DashboardData } from "@/lib/data/dashboard/types"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { createSupabaseServiceClient } from "@/lib/supabase/service"

/**
 * EXPERIMENT ONLY (branch experiment/neo4j). Times dashboard reads against
 * both stores from wherever this function runs, so the production path
 * (browser to Vercel to store) can be measured without switching the
 * deployment to neo4j mode. Returns timings only, never rows.
 *
 *   GET ?run=neo4j|supabase&op=boxes|items|tags|root   one read, as a ported route would do it
 *   GET ?run=probe[&n=15]                              both stores, interleaved, from the server
 *
 * Whose data: the signed-in user's. On a Vercel preview deployment only, a
 * request without a session falls back to the account with the most boxes,
 * read with the service client, because the login page's captcha does not
 * load on preview hostnames. Previews sit behind Vercel's own sign-in, and
 * the fallback is off everywhere else, production included.
 */
export const maxDuration = 60

type Backend = "supabase" | "neo4j"
type Op = "boxes" | "items" | "tags" | "root"
const OPS: Op[] = ["boxes", "items", "tags", "root"]

function previewSamplingAllowed(): boolean {
  return process.env.VERCEL_ENV === "preview"
}

let sampleUserId: string | null = null

/** The owner of the most boxes: the fullest dashboard there is to time. */
async function pickSampleUser(service: SupabaseClient): Promise<string | null> {
  if (sampleUserId) return sampleUserId
  const { data, error } = await service.from("boxes").select("user_id").limit(1000)
  if (error) throw error
  const counts: Record<string, number> = {}
  let best: string | null = null
  for (const row of data ?? []) {
    const owner = row.user_id as string
    counts[owner] = (counts[owner] ?? 0) + 1
    if (best === null || counts[owner] > counts[best]) best = owner
  }
  sampleUserId = best
  return best
}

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
    // Same first step as every ported read route: the session is verified with `getClaims()`,
    // locally when the project signs with an asymmetric key, so `authMs` is what a read pays.
    const authStarted = performance.now()
    const sessionClient = await createSupabaseServerClient()
    const user = await readSessionUser(sessionClient.auth)
    let authMs = round(performance.now() - authStarted)
    let userId = user?.id ?? null
    let reader = sessionClient as unknown as SupabaseClient
    let identity: "session" | "preview-sample" = "session"

    if (!userId) {
      if (!previewSamplingAllowed()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
      const service = createSupabaseServiceClient()
      userId = await pickSampleUser(service)
      if (!userId) return NextResponse.json({ error: "No collection to sample" }, { status: 404 })
      const sampled = userId
      // No session to check here, so time one Supabase Auth round trip from this function as its stand-in.
      authMs = round(await timed(() => service.auth.admin.getUserById(sampled)))
      reader = service
      identity = "preview-sample"
    }
    const actingUser = userId

    const params = request.nextUrl.searchParams
    const run = params.get("run") ?? "probe"
    const region = process.env.VERCEL_REGION ?? "not on Vercel"
    const stores: Record<Backend, DashboardData> = {
      supabase: createSupabaseDashboard(reader),
      neo4j: createGraphDashboard(),
    }
    const headers = { "Cache-Control": "private, no-store" }

    if (run === "supabase" || run === "neo4j") {
      const op = (params.get("op") ?? "root") as Op
      if (OPS.indexOf(op) < 0) return NextResponse.json({ error: "Invalid op" }, { status: 400 })
      const storeMs = await timed(async () => {
        if (run === "neo4j") await ensureGraphUser(actingUser)
        await runOp(stores[run], actingUser, op)
      })
      return NextResponse.json({ run, op, region, identity, authMs, storeMs: round(storeMs) }, { headers })
    }

    if (run !== "probe") return NextResponse.json({ error: "Invalid run" }, { status: 400 })
    const requested = Number(params.get("n") ?? 15)
    const n = Number.isInteger(requested) ? Math.min(30, Math.max(1, requested)) : 15
    // For comparison: the Auth-server check that writes still pay, and every read paid before.
    const authServerMs = identity === "session" ? round(await timed(() => sessionClient.auth.getUser())) : null
    // The first graph call on a cold function opens the connection; report it on its own.
    const firstNeo4jMs = await timed(async () => {
      await ensureGraphUser(actingUser)
      await stores.neo4j.loadRoot(actingUser)
    })
    const firstSupabaseMs = await timed(() => stores.supabase.loadRoot(actingUser))
    const order: Backend[] = ["supabase", "neo4j"]
    const samples: Record<Backend, number[]> = { supabase: [], neo4j: [] }
    for (let pass = 0; pass < n + 2; pass++) {
      for (let offset = 0; offset < order.length; offset++) {
        const backend = order[(pass + offset) % order.length]
        const ms = await timed(() => stores[backend].loadRoot(actingUser))
        // Two warm-up rounds are not recorded.
        if (pass >= 2) samples[backend].push(ms)
      }
    }
    return NextResponse.json(
      {
        run,
        region,
        identity,
        authMs,
        authServerMs,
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
