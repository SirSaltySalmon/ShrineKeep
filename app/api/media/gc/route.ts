import type { NextRequest } from "next/server"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { drainMediaGc, rejectWorkerRequest, type DrainResult } from "@/lib/media/server/gc-worker"
import { reconcileMediaAssets, ReconcileBreakerError, type ReconcileResult } from "@/lib/media/server/reconcile"
import { captureRouteException } from "@/lib/monitoring/sentry"

export const runtime = "nodejs"
export const maxDuration = 60

/** Leave headroom under `maxDuration` for the response. */
const TOTAL_BUDGET_MS = 50_000
const RECONCILE_BUDGET_MS = 20_000
const BATCH_LIMIT = 10

const headers = { "Cache-Control": "no-store" }

type ReconcileReport =
  ReconcileResult | { error: "breaker"; scanned: number; unreferenced: number } | { error: "failed" }

/**
 * The daily GC cron (Vercel cron GET with `Authorization: Bearer CRON_SECRET`;
 * POST works too). The one GC path in both modes.
 *
 * - supabase mode: drains the queue with the existing `media_claim_gc` until
 *   the time budget is spent or nothing is due.
 * - neo4j mode without `GRAPH_OWNS_STORAGE`: runs nothing and says so (the
 *   files are shared with the Postgres copy); no privileged client is built.
 * - neo4j mode with it: first the reconcile pass (queues `ready` item photos
 *   the graph no longer references; refuses if that looks like a wrong
 *   graph), then the drain, where every claim is checked against the graph.
 *   Without the cutover marker in the graph both do nothing.
 */
async function gcResponse(request: NextRequest) {
  const started = Date.now()
  const secret = process.env.CRON_SECRET ?? process.env.MEDIA_GC_WORKER_SECRET
  const forwarded = new Request(request.url, { method: "POST", headers: request.headers })
  const rejected = await rejectWorkerRequest(forwarded, secret)
  if (rejected) return rejected

  const neo4j = getDataBackend() === "neo4j"
  if (neo4j && !graphMayDeleteStorage()) {
    return Response.json(
      { claimed: 0, deleted: 0, retry: 0, deferred: 0, skipped: "graph_does_not_own_storage" },
      { headers }
    )
  }

  const service = createSupabaseServiceClient()
  let reconcile: ReconcileReport | undefined
  if (neo4j) {
    try {
      reconcile = await reconcileMediaAssets(service, { budgetMs: RECONCILE_BUDGET_MS })
    } catch (error) {
      reconcile =
        error instanceof ReconcileBreakerError
          ? { error: "breaker", scanned: error.scanned, unreferenced: error.unreferenced }
          : { error: "failed" }
      console.error("[media/gc] reconcile:", error instanceof Error ? error.message : error)
      captureRouteException(error, { area: "media", route: "/api/media/gc", tags: { operation: "reconcile" } })
    }
  }

  let counts: DrainResult
  try {
    counts = await drainMediaGc(createMediaGcDependencies(service), {
      limit: BATCH_LIMIT,
      budgetMs: Math.max(0, TOTAL_BUDGET_MS - (Date.now() - started)),
    })
  } catch {
    return Response.json({ error: "worker_unavailable" }, { status: 503, headers })
  }
  const body = {
    claimed: counts.claimed,
    deleted: counts.deleted,
    retry: counts.retry,
    deferred: counts.deferred,
    ...(reconcile ? { reconcile } : {}),
  }
  const unhealthy = counts.failed || counts.retry > 0 || counts.deferred > 0 || (reconcile && "error" in reconcile)
  return Response.json(body, { headers, status: unhealthy ? 503 : 200 })
}

export async function GET(request: NextRequest) {
  return gcResponse(request)
}

export async function POST(request: NextRequest) {
  return gcResponse(request)
}
