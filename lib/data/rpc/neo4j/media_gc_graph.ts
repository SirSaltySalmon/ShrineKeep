import type { SupabaseClient } from "@supabase/supabase-js"
import { graphMayDeleteStorage } from "@/lib/data/backend"
import { hasCutoverMarker } from "@/lib/graph/cutover-marker"
import { readRows } from "@/lib/graph/tx"
import { isUuid, mediaServiceClient } from "./media_shared"

/**
 * Garbage-collection safety for neo4j mode: the graph is the authority on
 * which item-photo files are referenced.
 *
 * Postgres decides whether an asset is garbage with
 * `sharing_private.media_has_live_refs`: a `photos` row, a `public_profiles`
 * avatar, or a live copy lease. In neo4j mode photos live in the graph, so an
 * asset referenced only from a graph `Photo` looks unreferenced to Postgres.
 * Avatars stay decided by Postgres (`public_profiles`), so the graph's copy of
 * `User.avatar_asset_id` is never consulted.
 *
 * Nothing here deletes a file or queues an asset unless `graphOwnsStorage()`
 * holds: `GRAPH_OWNS_STORAGE=true` and the graph carries the cutover marker
 * (an empty or half-imported graph would make every image look unreferenced).
 */

type MarkerCheck = () => Promise<boolean>
let markerCheck: MarkerCheck = hasCutoverMarker

/**
 * Replace the cutover-marker check (tests: the local graph is shared, so they
 * must not write the marker into it). `null` restores the real check.
 */
export function setCutoverMarkerCheckForTesting(check: MarkerCheck | null): void {
  markerCheck = check ?? hasCutoverMarker
}

/** Whether neo4j mode may queue or delete stored files: the flag AND the cutover marker. */
export async function graphOwnsStorage(): Promise<boolean> {
  if (!graphMayDeleteStorage()) return false
  return await markerCheck()
}

/**
 * Of `assetIds`, the ones a graph `Photo` still references (`asset_id`).
 * Deliberately not anchored on an owner: this is a system check that must see
 * a reference from any account (a copied photo, a stale import), and missing
 * one deletes a file. One statement. Prefer `graphReferencedAssets`, which
 * also sees path-only references.
 */
export async function graphReferencedAssetIds(assetIds: string[]): Promise<Set<string>> {
  const ids = assetIds.filter(isUuid).map((id) => id.toLowerCase())
  if (ids.length === 0) return new Set()
  const rows = await readRows(
    `UNWIND $ids AS assetId
     WITH DISTINCT assetId
     WHERE EXISTS { MATCH (p:Photo) WHERE p.asset_id = assetId }
     RETURN assetId`,
    { ids }
  )
  return new Set(rows.map((row) => row.assetId as string))
}

export interface AssetRef {
  id: string
  /** Storage object path; its first segment is the owner's id. */
  objectPath: string
}

/**
 * Of `assets` (item photos), the ids the graph still references: any `Photo`
 * with this `asset_id` (any owner), or a `Photo` of the asset's owner whose
 * `storage_path` is the object path (legacy rows without an asset id). The
 * path match is anchored to the owner because a client may store any path on
 * its own photos; another user naming my path must not keep my file alive.
 * One statement.
 */
export async function graphReferencedAssets(assets: AssetRef[]): Promise<Set<string>> {
  const refs = assets
    .filter((asset) => isUuid(asset.id) && typeof asset.objectPath === "string")
    .map((asset) => ({
      id: asset.id.toLowerCase(),
      path: asset.objectPath,
      owner: asset.objectPath.split("/")[0].toLowerCase(),
    }))
  if (refs.length === 0) return new Set()
  const rows = await readRows(
    `UNWIND $refs AS ref
     WITH ref
     WHERE EXISTS { MATCH (p:Photo) WHERE p.asset_id = ref.id }
        OR EXISTS { MATCH (i:Item)-[:HAS_PHOTO]->(p:Photo) WHERE p.storage_path = ref.path AND i.user_id = ref.owner }
     RETURN DISTINCT ref.id AS assetId`,
    { refs }
  )
  return new Set(rows.map((row) => row.assetId as string))
}

export type QueueOutcome =
  "queued" | "graph_referenced" | "postgres_referenced" | "not_found" | "storage_not_owned_by_graph"

/**
 * For the neo4j-mode paths that release registered assets: queue each asset
 * for collection when nothing in the graph references it any more. Without
 * `graphOwnsStorage()` this does nothing and says so.
 *
 * One graph read, then one batched SQL call (`media_enqueue_unreferenced`,
 * which takes the account and asset locks and queues only when Postgres holds
 * no live reference either). An asset that gains a graph reference after this
 * check is still safe: the neo4j claim handler checks the graph again, twice,
 * before handing any file to the worker.
 *
 * Call after the graph write that removed the photos has committed.
 */
export async function queueAssetsIfUnreferencedInGraph(
  assetIds: string[],
  service?: SupabaseClient
): Promise<Record<string, QueueOutcome>> {
  const ids = Array.from(new Set(assetIds.filter(isUuid).map((id) => id.toLowerCase())))
  const outcome: Record<string, QueueOutcome> = {}
  if (!(await graphOwnsStorage())) {
    ids.forEach((id) => (outcome[id] = "storage_not_owned_by_graph"))
    return outcome
  }
  if (ids.length === 0) return outcome
  const client = service ?? (await mediaServiceClient())
  const paths = await client.from("media_assets").select("id, object_path").in("id", ids)
  if (paths.error) throw paths.error
  const known = (paths.data ?? []) as Array<{ id: string; object_path: string }>
  const referenced = await graphReferencedAssets(known.map((row) => ({ id: row.id, objectPath: row.object_path })))
  const candidates: string[] = []
  for (const id of ids) {
    if (referenced.has(id)) outcome[id] = "graph_referenced"
    else candidates.push(id)
  }
  if (candidates.length === 0) return outcome
  const outcomes = await enqueueUnreferenced(client, candidates)
  for (const id of candidates) {
    const result = outcomes[id]
    outcome[id] =
      result === "queued" || result === "deleting"
        ? "queued"
        : result === "postgres_referenced"
          ? "postgres_referenced"
          : "not_found"
  }
  return outcome
}

/** `media_enqueue_unreferenced`: per-asset outcome keyed by lower-case id. */
export async function enqueueUnreferenced(
  client: SupabaseClient,
  assetIds: string[],
  notBefore?: Date
): Promise<Record<string, string>> {
  if (assetIds.length === 0) return {}
  const args: Record<string, unknown> = { p_asset_ids: assetIds }
  if (notBefore) args.p_not_before = notBefore.toISOString()
  const { data, error } = await client.rpc("media_enqueue_unreferenced", args)
  if (error) throw error
  const envelope = data as { ok?: unknown; data?: { outcomes?: Record<string, string> } } | null
  if (envelope?.ok !== true || !envelope.data?.outcomes) throw new Error("media_enqueue_unreferenced failed")
  const result: Record<string, string> = {}
  const outcomes = envelope.data.outcomes
  Object.keys(outcomes).forEach((key) => (result[key.toLowerCase()] = outcomes[key]))
  return result
}
