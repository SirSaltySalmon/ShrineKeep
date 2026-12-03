import { NextResponse } from "next/server"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { getBackendRpc } from "@/lib/data/rpc"
import { purgeQueuedAccount, readPurgeQueuePage, type PurgeQueueRow } from "@/lib/judge/purge-account"
import { isGraphConfigured } from "@/lib/graph/driver"
import { writeGraphHeartbeat } from "@/lib/graph/heartbeat"
import { withCron } from "@/lib/http/route"
import { captureRouteException } from "@/lib/monitoring/sentry"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import type { ServiceSupabase } from "@/lib/supabase/types"

export const runtime = "nodejs"

const TIME_BUDGET_MS = 20_000
const PAGE_SIZE = 50
const MAX_FAILURES_IN_A_ROW = 3
const QUEUE_READ_FAILED = "Failed to read the purge queue"

/**
 * GET /api/judge/sweep (cron, bearer `CRON_SECRET`)
 *
 * Purges every account in `sandbox_purge_queue`, oldest first: graph, then
 * storage, then the row (see `purgeQueuedAccount`). The queue is filled by a
 * trigger on every `public.users` delete, so this covers sandboxes, bans and
 * accounts deleted anywhere else. Rows whose storage purge was skipped stay
 * queued (`kept`, marked `graph_purged_at`) and are passed by until the graph
 * owns storage; the walk pages with a keyset cursor, so neither kept nor
 * failing rows hold up the rows behind them.
 *
 * Neo4j mode also runs the social history retention once per run.
 *
 * Whenever a graph is configured (in either mode) the run starts with one
 * heartbeat write, which keeps a free Aura instance from pausing after 72
 * hours without activity (`lib/graph/heartbeat.ts`). A failed beat never fails
 * the sweep; the response says so.
 */
export const GET = withCron(sweep, { area: "judge", route: "/api/judge/sweep", fallback: "Sweep failed" })

async function sweep() {
  const heartbeatFailed = !(await beat())
  const service = createSupabaseServiceClient()
  const started = Date.now()
  // Before the graph owns storage, a row whose graph is already purged has nothing left to run.
  const graphPendingOnly = getDataBackend() === "neo4j" && !graphMayDeleteStorage()
  let purged = 0
  let failed = 0
  let kept = 0
  let failedInARow = 0
  let readFailed = false
  let cursor: PurgeQueueRow | null = null

  outer: for (;;) {
    if (Date.now() - started > TIME_BUDGET_MS) break
    let rows: PurgeQueueRow[]
    try {
      rows = await readPurgeQueuePage(service, cursor, PAGE_SIZE, { graphPendingOnly })
    } catch (cause) {
      captureRouteException(cause, { area: "judge", route: "/api/judge/sweep", tags: { operation: "read_queue" } })
      readFailed = true
      break
    }
    for (let index = 0; index < rows.length; index++) {
      if (Date.now() - started > TIME_BUDGET_MS) break outer
      cursor = rows[index]
      try {
        const outcome = await purgeQueuedAccount(cursor.user_id, { service })
        if (outcome.queueRowDeleted) purged += 1
        else kept += 1
        failedInARow = 0
      } catch (cause) {
        // The row stays for the next run. One bad account must not hold up the rest, but several
        // failures in a row mean the graph or storage is down: stop.
        console.error("judge sweep:", cause)
        failed += 1
        failedInARow += 1
        if (failedInARow >= MAX_FAILURES_IN_A_ROW) break outer
      }
    }
    if (rows.length < PAGE_SIZE) break
  }

  const retentionFailed = getDataBackend() === "neo4j" ? !(await retainSocialHistory(service)) : false

  if (readFailed) {
    return NextResponse.json(
      {
        error: QUEUE_READ_FAILED,
        purged,
        failed,
        ...(retentionFailed ? { retention_failed: true } : {}),
        ...(heartbeatFailed ? { heartbeat_failed: true } : {}),
      },
      { status: 500 }
    )
  }
  return NextResponse.json({
    ok: true,
    purged,
    failed,
    ...(kept > 0 ? { kept } : {}),
    ...(retentionFailed ? { retention_failed: true } : {}),
    ...(heartbeatFailed ? { heartbeat_failed: true } : {}),
  })
}

/** One write to keep a free Aura instance awake. True when it landed or no graph is configured. */
async function beat(): Promise<boolean> {
  if (!isGraphConfigured()) return true
  try {
    await writeGraphHeartbeat()
    return true
  } catch (cause) {
    // `writeRows` has already reported it; an uptime monitor on /api/health catches a paused instance.
    console.error("judge sweep: graph heartbeat:", cause instanceof Error ? cause.message : cause)
    return false
  }
}

/**
 * The graph port of `social_retain_history` has no scheduler of its own (the SQL one was meant
 * for pg_cron); this daily cron runs it once with the SQL default retention. Never fails the sweep.
 */
async function retainSocialHistory(service: ServiceSupabase): Promise<boolean> {
  try {
    const { error } = await getBackendRpc(service)("social_retain_history", {})
    if (error) {
      console.error("judge sweep: social_retain_history:", error)
      return false
    }
    return true
  } catch (cause) {
    console.error("judge sweep: social_retain_history:", cause)
    return false
  }
}
