import type { SupabaseClient } from "@supabase/supabase-js"
import { graphMayDeleteStorage } from "@/lib/data/backend"
import { readRows } from "@/lib/graph/tx"
import { isUuid, mediaServiceClient, readMediaAsset } from "./media_shared"

/**
 * Garbage-collection safety for neo4j mode.
 *
 * Postgres decides whether an asset is garbage with
 * `sharing_private.media_has_live_refs`: a `photos` row, a `public_profiles`
 * avatar, or a live copy lease. In neo4j mode photos live in the graph, so an
 * asset referenced only from a graph `Photo` looks unreferenced to Postgres.
 * Nothing here deletes a file or queues an asset unless
 * `graphMayDeleteStorage()` is true, and when it is, every asset is checked
 * against the graph first.
 */

/**
 * Of `assetIds`, the ones a graph `Photo` (`asset_id`) or `User`
 * (`avatar_asset_id`) still references. Deliberately not anchored on an owner:
 * this is a system check that must see a reference from any account (a copied
 * photo, a stale import), and missing one deletes a file. One statement.
 */
export async function graphReferencedAssetIds(assetIds: string[]): Promise<Set<string>> {
  const ids = assetIds.filter(isUuid).map((id) => id.toLowerCase())
  if (ids.length === 0) return new Set()
  const rows = await readRows(
    `UNWIND $ids AS assetId
     WITH DISTINCT assetId
     WHERE EXISTS { MATCH (p:Photo) WHERE p.asset_id = assetId }
        OR EXISTS { MATCH (u:User) WHERE u.avatar_asset_id = assetId }
     RETURN assetId`,
    { ids }
  )
  return new Set(rows.map((row) => row.assetId as string))
}

/** How long a claimed asset the graph still references stays out of the GC queue before it is checked again. */
export const GRAPH_REFERENCED_RECHECK_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Undo a `media_claim_gc` claim of an asset the graph still references,
 * without deleting anything: fenced on the claim token, the queue row loses
 * its claim and is parked until `delayMs` from now (a queue row that is not
 * due keeps the asset out of the claim sweep, which only picks up unqueued
 * assets), then the asset goes back from `deleting` to `ready` so it can be
 * signed again. `ready` is right for a referenced asset whatever its state
 * before the claim: graph writes attach only `ready` assets. Returns whether
 * the claim was still ours.
 */
export async function parkClaim(
  service: SupabaseClient,
  claim: { id: string; claimToken: string },
  delayMs: number,
  reason: string
): Promise<boolean> {
  const { data, error } = await service
    .from("media_gc_queue")
    .update({
      claim_token: null,
      claim_expires_at: null,
      next_attempt_at: new Date(Date.now() + delayMs).toISOString(),
      last_error: reason,
    })
    .eq("asset_id", claim.id)
    .eq("claim_token", claim.claimToken)
    .select("asset_id")
  if (error) throw error
  if (!data || data.length === 0) return false
  const restored = await service
    .from("media_assets")
    .update({ state: "ready", updated_at: new Date().toISOString() })
    .eq("id", claim.id)
    .eq("state", "deleting")
  if (restored.error) throw restored.error
  return true
}

export type QueueOutcome = "queued" | "graph_referenced" | "postgres_referenced" | "not_found" | "storage_not_owned_by_graph"

/**
 * For the neo4j-mode delete paths (`sharing_delete_boxes`, item delete) that
 * release registered assets: queue each asset for collection when nothing in
 * the graph references it any more. Without `graphMayDeleteStorage()` this
 * does nothing and says so.
 *
 * The queueing itself goes through the existing SQL machinery
 * (`media_discard_upload`, which takes the account and asset locks and queues
 * only when Postgres holds no live reference either). An asset that gains a
 * graph reference after this check is still safe: `media_claim_gc` in neo4j
 * mode checks the graph again before handing any file to the worker.
 *
 * Call after the graph write that removed the photos has committed, with the
 * `asset_id`s of the removed photos (owner's own assets only are queued).
 */
export async function queueAssetsIfUnreferencedInGraph(
  assetIds: string[],
  service?: SupabaseClient
): Promise<Record<string, QueueOutcome>> {
  const ids = Array.from(new Set(assetIds.filter(isUuid).map((id) => id.toLowerCase())))
  const outcome: Record<string, QueueOutcome> = {}
  if (!graphMayDeleteStorage()) {
    ids.forEach((id) => (outcome[id] = "storage_not_owned_by_graph"))
    return outcome
  }
  if (ids.length === 0) return outcome
  const client = service ?? (await mediaServiceClient())
  const referenced = await graphReferencedAssetIds(ids)
  for (const id of ids) {
    if (referenced.has(id)) {
      outcome[id] = "graph_referenced"
      continue
    }
    const asset = await readMediaAsset(client, id)
    if (!asset) {
      outcome[id] = "not_found"
      continue
    }
    const { data, error } = await client.rpc("media_discard_upload", { p_owner_id: asset.owner_id, p_asset_id: id })
    if (error) throw error
    const envelope = data as { ok?: unknown; data?: { discarded?: unknown } } | null
    outcome[id] =
      envelope?.ok !== true ? "not_found" : envelope.data?.discarded === true ? "queued" : "postgres_referenced"
  }
  return outcome
}
