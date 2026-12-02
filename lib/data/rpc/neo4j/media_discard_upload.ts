import { graphOwnsStorage } from "./media_gc_graph"
import { readRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { mediaServiceClient, notFound, readMediaAsset, uuidArg } from "./media_shared"

/**
 * neo4j mode's `media_discard_upload(p_owner_id, p_asset_id)`: the client
 * gave up on an upload (a dialog closed without saving), so queue the asset
 * for collection unless something still references it.
 *
 * The SQL function asks only Postgres (`media_has_live_refs`), and in neo4j
 * mode the photos that reference an asset live in the graph. So:
 * - without `graphOwnsStorage()` (the flag and the cutover marker) nothing is queued (`discarded: false`):
 *   Postgres may still use the file, and the daily reconcile catches up later;
 * - an item photo the graph still references (any `Photo` with this
 *   `asset_id`, or one of the owner's photos at its object path) is not
 *   queued (`discarded: false`, no queue row);
 * - otherwise the SQL function runs as before (owner and asset locks, the
 *   Postgres reference check, the enqueue).
 * Avatars are decided by Postgres alone.
 *
 * Same envelopes as the SQL: 401 without an owner, 400 without an asset, 404
 * for an unknown asset or another owner's.
 */
async function graphReferences(ownerId: string, assetId: string, objectPath: string): Promise<boolean> {
  const rows = await readRows(
    `RETURN EXISTS { MATCH (p:Photo) WHERE p.asset_id = $assetId }
       OR EXISTS { MATCH (:User {id: $ownerId})-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo) WHERE p.storage_path = $objectPath }
       AS referenced`,
    { ownerId, assetId, objectPath }
  )
  return rows[0]?.referenced === true
}

const handler: GraphRpcHandler = async (args) => {
  const ownerId = uuidArg(args.p_owner_id)
  const assetId = uuidArg(args.p_asset_id)
  if (ownerId === null) return fail("authentication_required", 401)
  if (assetId === null) return fail("invalid_input", 400)

  const service = await mediaServiceClient()
  const asset = await readMediaAsset(service, assetId)
  if (!asset || asset.owner_id.toLowerCase() !== ownerId) return notFound()
  const kept = ok({ assetId, discarded: false })
  if (!(await graphOwnsStorage())) return kept
  if (asset.bucket === "item-photos" && (await graphReferences(ownerId, assetId, asset.object_path))) return kept

  const { data, error } = await service.rpc("media_discard_upload", { p_owner_id: ownerId, p_asset_id: assetId })
  if (error) throw error
  return data
}

export default handler
