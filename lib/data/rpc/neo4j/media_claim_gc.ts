import { graphMayDeleteStorage } from "@/lib/data/backend"
import { GRAPH_REFERENCED_RECHECK_MS, graphReferencedAssetIds, parkClaim } from "./media_gc_graph"
import { integerArg, invalidInput, mediaServiceClient } from "./media_shared"
import { ok, type GraphRpcHandler } from "./shared"

/**
 * Neo4j-mode `media_claim_gc(p_limit)` (SQL: `20260907181159_media_gc_worker_leases.sql`).
 *
 * - `graphMayDeleteStorage()` false (the default): claims nothing, so the
 *   worker deletes nothing. Postgres cannot see graph references, and the
 *   files are shared with supabase mode.
 * - true: claims through the real SQL function, then asks the graph about
 *   every claimed asset. One a graph `Photo` or `User` still references is
 *   not handed to the worker: its claim is undone and it is parked out of the
 *   queue for `GRAPH_REFERENCED_RECHECK_MS` (see `parkClaim`). If the graph
 *   cannot be asked, the error is raised and nothing is handed out, so
 *   nothing is deleted on an unanswered question.
 */

type Claimed = { id: string; bucket: string; objectPath: string; claimToken: string }

const handler: GraphRpcHandler = async (args) => {
  const limit = integerArg(args.p_limit)
  if (limit === null || limit < 1 || limit > 50) return invalidInput()
  if (!graphMayDeleteStorage()) return ok({ assets: [] })

  const service = await mediaServiceClient()
  const { data, error } = await service.rpc("media_claim_gc", { p_limit: limit })
  if (error) throw error
  const envelope = data as { ok?: unknown; data?: { assets?: unknown } } | null
  if (envelope?.ok !== true || !Array.isArray(envelope.data?.assets)) return data
  const claimed = envelope.data.assets as Claimed[]
  if (claimed.length === 0) return data

  // If the graph cannot answer, this throws and hands the worker nothing. The
  // claims stay `deleting` until their two-minute lease expires and the next
  // run claims and checks them again; their earlier state is unknown here, so
  // they are not restored.
  const referenced = await graphReferencedAssetIds(claimed.map((asset) => asset.id))
  const free: Claimed[] = []
  for (const asset of claimed) {
    if (referenced.has(String(asset.id).toLowerCase())) {
      await parkClaim(service, asset, GRAPH_REFERENCED_RECHECK_MS, "graph_referenced")
    } else {
      free.push(asset)
    }
  }
  return ok({ assets: free })
}

export default handler
