import { NextRequest } from "next/server"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { getBackendRpc } from "@/lib/data/rpc"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { mediaGcWorkerResponse, type GcDependencies } from "@/lib/media/server/gc-worker"

export const runtime = "nodejs"

/**
 * In neo4j mode without `GRAPH_OWNS_STORAGE`, GC must not run: photos live in
 * the graph, so Postgres sees graph-referenced assets as garbage, and the
 * files are shared with supabase mode. These dependencies claim nothing, so
 * no file is removed and no claim is completed; no privileged client is built.
 */
const GRAPH_GC_DISABLED: GcDependencies = {
  rpc: async () => ({ data: { ok: true, data: { assets: [] } }, error: null }),
  remove: async () => ({ error: "graph_does_not_own_storage" }),
}

/**
 * Chosen GC trigger (W2): Vercel cron GET to this route with `Authorization: Bearer CRON_SECRET`.
 * The same worker core as `supabase/functions/media-gc`. Hobby cron is daily; Pro can run every minute.
 * Clone observation uses the same route (see `supabase/operations/schedule-media-gc.sql`).
 */
async function gcResponse(request: NextRequest) {
  const secret = process.env.CRON_SECRET ?? process.env.MEDIA_GC_WORKER_SECRET
  const forwarded = new Request(request.url, { method: "POST", headers: request.headers })
  if (getDataBackend() === "neo4j") {
    if (!graphMayDeleteStorage()) {
      // Same secret check as a real run, then say that nothing ran.
      const response = await mediaGcWorkerResponse(forwarded, secret, () => GRAPH_GC_DISABLED)
      if (response.status !== 200) return response
      return Response.json(
        { ...(await response.json()), skipped: "graph_does_not_own_storage" },
        { headers: { "Cache-Control": "no-store" } }
      )
    }
    // Claims are checked against the graph before any file is handed to the worker.
    return mediaGcWorkerResponse(forwarded, secret, () =>
      createMediaGcDependencies(createSupabaseServiceClient(), getBackendRpc)
    )
  }
  return mediaGcWorkerResponse(forwarded, secret, () => createMediaGcDependencies(createSupabaseServiceClient()))
}

export async function GET(request: NextRequest) {
  return gcResponse(request)
}

export async function POST(request: NextRequest) {
  return gcResponse(request)
}
