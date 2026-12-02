import type { SupabaseClient } from "@supabase/supabase-js"
import { graphOwnsStorage, graphReferencedAssets } from "./media_gc_graph"
import { integerArg, invalidInput, isUuid, mediaServiceClient } from "./media_shared"
import { ok, type GraphRpcHandler } from "./shared"

/**
 * Neo4j-mode `media_claim_gc(p_limit, p_only_owner?)`: the only gate in neo4j
 * mode that can hand a stored file to the deletion worker.
 *
 * - `graphOwnsStorage()` false (no `GRAPH_OWNS_STORAGE=true`, or no cutover
 *   marker in the graph): claims nothing, so the worker deletes nothing.
 * - true: claims through `media_claim_gc_queued` (queued rows, crash-leftover
 *   `deleting` assets and abandoned uploads; never an unqueued `ready` asset),
 *   then asks the graph about every claimed item photo:
 *   - still referenced (a `Photo` with this `asset_id`, or a `Photo` of the
 *     owner with this `storage_path`): `media_release_claim` as referenced,
 *     off the queue and `ready`;
 *   - unreferenced, and handed out without a quarantine only when that cannot
 *     race a live write: an abandoned `pending` upload, an account that is
 *     gone, a row already through the quarantine (`quarantined`, recorded on
 *     the queue row; includes removal retries), or a crash leftover that was
 *     `deleting` with no queue row at all;
 *   - otherwise (a `ready` asset, or a claim cut off before its quarantine):
 *     quarantine (`media_defer_claim`, about ten minutes). It stays `deleting`
 *     so nothing can attach it, and is handed out only on a later claim after
 *     a second graph check. This closes the race with a concurrent write that
 *     re-references it.
 *   Avatars are decided by Postgres alone (the SQL re-checks
 *   `public_profiles`) and are handed out as claimed.
 * - The graph cannot be asked: the item-photo claims of this batch are
 *   released with their earlier state and the error is raised, so no live
 *   image is left `deleting` and nothing is deleted on an unanswered question.
 *   Avatar claims, which need no graph, are left to expire and be claimed
 *   again (releasing them would drop their queue rows for good).
 *
 * `examined` reports how many claims the SQL made, so a drain loop can tell
 * "nothing left" from "everything this batch was held back".
 */

export const QUARANTINE_SECONDS = 10 * 60

export interface QueuedClaim {
  id: string
  bucket: string
  objectPath: string
  claimToken: string
  previousState?: string
  ownerExists?: boolean
  wasQueued?: boolean
  quarantined?: boolean
}

/** Whether an unreferenced item-photo claim may go to the worker now (see above). */
export function handOutWithoutQuarantine(claim: QueuedClaim): boolean {
  if (claim.previousState === "pending") return true
  if (claim.ownerExists === false) return true
  if (claim.quarantined === true) return true
  return claim.previousState === "deleting" && claim.wasQueued === false
}

type Settlement = "release" | "release_referenced" | "defer"

async function settle(service: SupabaseClient, how: Settlement, claim: QueuedClaim) {
  const args: Record<string, unknown> = { p_asset_id: claim.id, p_claim_token: claim.claimToken }
  if (how === "defer") args.p_seconds = QUARANTINE_SECONDS
  if (how === "release_referenced") args.p_referenced = true
  const { error } = await service.rpc(how === "defer" ? "media_defer_claim" : "media_release_claim", args)
  if (error) throw error
}

const handler: GraphRpcHandler = async (args) => {
  const limit = integerArg(args.p_limit)
  if (limit === null || limit < 1 || limit > 50) return invalidInput()
  const onlyOwner = args.p_only_owner
  if (onlyOwner !== undefined && onlyOwner !== null && !isUuid(onlyOwner)) return invalidInput()
  if (!(await graphOwnsStorage())) return ok({ assets: [], examined: 0 })

  const service = await mediaServiceClient()
  const { data, error } = await service.rpc("media_claim_gc_queued", {
    p_limit: limit,
    p_only_owner: typeof onlyOwner === "string" ? onlyOwner.toLowerCase() : null,
  })
  if (error) throw error
  const envelope = data as { ok?: unknown; data?: { assets?: unknown } } | null
  if (envelope?.ok !== true || !Array.isArray(envelope.data?.assets)) return data
  const claimed = envelope.data.assets as QueuedClaim[]
  if (claimed.length === 0) return ok({ assets: [], examined: 0 })

  const photos = claimed.filter((claim) => claim.bucket === "item-photos")
  let referenced: Set<string>
  try {
    referenced = await graphReferencedAssets(photos.map((claim) => ({ id: claim.id, objectPath: claim.objectPath })))
  } catch (graphError) {
    // Give the item-photo claims back before reporting the failure; one failed
    // release must not keep the others `deleting`.
    await Promise.all(photos.map((claim) => settle(service, "release", claim).catch(() => undefined)))
    throw graphError
  }

  const handOut: QueuedClaim[] = []
  for (const claim of claimed) {
    if (claim.bucket !== "item-photos") {
      handOut.push(claim)
    } else if (referenced.has(String(claim.id).toLowerCase())) {
      await settle(service, "release_referenced", claim)
    } else if (handOutWithoutQuarantine(claim)) {
      handOut.push(claim)
    } else {
      await settle(service, "defer", claim)
    }
  }
  return ok({
    assets: handOut.map((claim) => ({
      id: claim.id,
      bucket: claim.bucket,
      objectPath: claim.objectPath,
      claimToken: claim.claimToken,
    })),
    examined: claimed.length,
  })
}

export default handler
