import { graphMayDeleteStorage } from "@/lib/data/backend"
import { fail, type GraphRpcHandler } from "./shared"
import { invalidInput, mediaServiceClient, uuidArg } from "./media_shared"

/**
 * Neo4j-mode `media_complete_gc(p_asset_id, p_claim_token, p_success)`
 * (SQL: `20260907181159_media_gc_worker_leases.sql`).
 *
 * - `graphMayDeleteStorage()` false: neo4j mode never claims (see
 *   `media_claim_gc`), so there is nothing to complete. Answers the SQL's
 *   `conflict` (the claim is not ours) and changes nothing.
 * - true: the claim came from the SQL function and was checked against the
 *   graph there, so completion is the SQL function itself, unchanged (it is
 *   fenced on the claim token and re-checks Postgres references). A graph
 *   photo cannot attach the asset in between: it is `deleting`, and graph
 *   writes accept only `ready` assets (`media_get_owned_asset`).
 */
const handler: GraphRpcHandler = async (args) => {
  const assetId = uuidArg(args.p_asset_id)
  const claimToken = uuidArg(args.p_claim_token)
  const success = args.p_success
  if (assetId === null || claimToken === null || typeof success !== "boolean") return invalidInput()
  if (!graphMayDeleteStorage()) return fail("conflict", 409)

  const service = await mediaServiceClient()
  const { data, error } = await service.rpc("media_complete_gc", {
    p_asset_id: assetId,
    p_claim_token: claimToken,
    p_success: success,
  })
  if (error) throw error
  return data
}

export default handler
