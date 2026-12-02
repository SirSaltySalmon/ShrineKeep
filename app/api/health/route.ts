import { timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getDataBackend } from "@/lib/data/backend"
import { isGraphConfigured } from "@/lib/graph/driver"
import { readRows } from "@/lib/graph/tx"
import { readGraphSchemaStatus, type GraphSchemaStatus } from "@/lib/graph/schema-status"
import { createSupabaseServiceClient } from "@/lib/supabase/service"

export const runtime = "nodejs"

/**
 * Liveness of the stores the app depends on, for an uptime monitor.
 *
 * Anyone gets `{ status: "ok" | "degraded" }` with 200 or 503. The per-check
 * detail (which store failed, how long it took, which schema objects are
 * missing) is returned only with `Authorization: Bearer <CRON_SECRET>`.
 * Error messages are never returned, only codes.
 *
 * In supabase mode the graph is pinged only if it is configured, and its
 * state does not affect the answer.
 */

/** Per check. Below the driver's 5 s connect timeout so a dead store answers quickly. */
const CHECK_TIMEOUT_MS = 4_000

type CheckState = "up" | "down" | "skipped"

interface CheckResult {
  state: CheckState
  ms?: number
  /** A driver code or error name, never a message. */
  error?: string
}

class CheckTimeoutError extends Error {
  constructor() {
    super("timeout")
    this.name = "CheckTimeoutError"
  }
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CheckTimeoutError()), CHECK_TIMEOUT_MS)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

function errorLabel(error: unknown): string {
  if (error instanceof CheckTimeoutError) return "timeout"
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === "string" && code) return code
  if (error instanceof Error && error.name) return error.name
  return "unknown"
}

async function timed(check: () => Promise<void>): Promise<CheckResult> {
  const started = Date.now()
  try {
    await withTimeout(check())
    return { state: "up", ms: Date.now() - started }
  } catch (error) {
    return { state: "down", ms: Date.now() - started, error: errorLabel(error) }
  }
}

async function pingGraph(): Promise<void> {
  // `report: false`: the answer carries the failure; a monitor polling during an outage must not flood Sentry.
  const rows = await readRows("RETURN 1 AS ok", {}, { timeoutMs: CHECK_TIMEOUT_MS, report: false })
  if (rows[0]?.ok !== 1) throw new Error("unexpected_reply")
}

async function pingPostgres(): Promise<void> {
  const { error } = await createSupabaseServiceClient().from("users").select("id").limit(1)
  if (error) throw error
}

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  const header = request.headers.get("authorization")
  if (!secret || !header) return false
  const actual = Buffer.from(header)
  const expected = Buffer.from(`Bearer ${secret}`)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export async function GET(request: NextRequest) {
  const backend = getDataBackend()
  const graphRequired = backend === "neo4j"

  const [graph, postgres] = await Promise.all([
    graphRequired || isGraphConfigured()
      ? timed(pingGraph)
      : Promise.resolve<CheckResult>({ state: "skipped" }),
    timed(pingPostgres),
  ])

  let schema: (CheckResult & Partial<GraphSchemaStatus>) | undefined
  if (graphRequired) {
    if (graph.state !== "up") {
      schema = { state: "skipped" }
    } else {
      let status: GraphSchemaStatus | undefined
      const result = await timed(async () => {
        status = await readGraphSchemaStatus({ timeoutMs: CHECK_TIMEOUT_MS, report: false })
      })
      if (result.state === "up" && status && (status.missing.length > 0 || status.notOnline.length > 0)) {
        schema = { state: "down", ms: result.ms, error: "schema_incomplete", ...status }
      } else {
        schema = { ...result, ...(status ?? {}) }
      }
    }
  }

  // In supabase mode the graph serves nothing, so its state is detail only.
  const healthy =
    postgres.state === "up" && (!graphRequired || (graph.state === "up" && schema?.state === "up"))

  const status = healthy ? "ok" : "degraded"
  const body = isAuthorized(request)
    ? { status, backend, checks: { graph, postgres, ...(schema ? { schema } : {}) } }
    : { status }

  return NextResponse.json(body, {
    status: healthy ? 200 : 503,
    headers: { "Cache-Control": "no-store, max-age=0" },
  })
}
