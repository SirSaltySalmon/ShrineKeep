import { readRows, writeRows } from "@/lib/graph/tx"
import {
  authenticationRequired,
  invalidInput,
  isUuid,
  mediaServiceClient,
  notFound,
  parseLegacyStoragePath,
  readMediaAsset,
  uuidArg,
} from "./media_shared"
import { ok, type GraphRpcHandler } from "./shared"

/**
 * Neo4j port of `public.media_register_legacy_photo_for_owner(p_actor_id, p_photo_id)`
 * (`20260907174306_sharing_owner_media_and_ownership.sql`): the owner Dashboard
 * registers a pre-registry photo (a `storage_path` but no `asset_id`) the first
 * time it is viewed, so `media_authorize_owner_reference` can sign it.
 *
 * Neo4j-mode behaviour: the asset is registered **in Postgres through the real
 * SQL function**, and only when Postgres still has the same photo row (graph
 * photos imported from Postgres keep their id). That call writes
 * `photos.asset_id` in Postgres too, so the new asset has a live Postgres
 * reference and the supabase-mode GC sweep can never collect the file. The
 * resulting `asset_id` (and the canonical `storage_path`) are then copied onto
 * the graph `Photo`, guarded so a graph photo that has since been given another
 * asset or points at another path is left alone.
 *
 * A photo that exists only in the graph is **not** registered: an asset row
 * with no Postgres reference is exactly what the Postgres GC sweep deletes an
 * hour later, which would break the file for both modes. The SQL's `not_found`
 * comes back, `lib/media/server/http.ts` ignores it, and the authorize call
 * then answers as it does for any unregistered upload (`not_found`; external
 * `https` URLs are still served).
 */

const GRAPH_PHOTO = `
MATCH (:User {id: $actorId})-[:OWNS]->(:Item {user_id: $actorId})-[:HAS_PHOTO]->(p:Photo {id: $photoId})
RETURN p.asset_id AS assetId, p.storage_path AS storagePath, p.url AS url
LIMIT 1`

/** Copies the registered asset onto the photo, bumping the revision as the Postgres `photos` update trigger does. */
const MIRROR_ASSET = `
MATCH (owner:User {id: $userId})-[:OWNS]->(:Item {user_id: $userId})-[:HAS_PHOTO]->(p:Photo {id: $photoId})
WHERE p.asset_id IS NULL
SET owner.lock_nonce = randomUUID(),
    owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1,
    p.asset_id = $assetId,
    p.storage_path = $objectPath
RETURN p.id AS id`

type Envelope = { ok?: unknown; data?: { assetId?: unknown; state?: unknown } }

const handler: GraphRpcHandler = async (args) => {
  const actorId = uuidArg(args.p_actor_id)
  const photoId = uuidArg(args.p_photo_id)
  if (actorId === null) return authenticationRequired()
  if (photoId === null) return invalidInput()

  const found = await readRows(GRAPH_PHOTO, { actorId, photoId })
  if (found.length === 0) return notFound()
  const photo = found[0]
  const service = await mediaServiceClient()

  if (typeof photo.assetId === "string" && photo.assetId !== "") {
    const asset = isUuid(photo.assetId) ? await readMediaAsset(service, photo.assetId.toLowerCase()) : null
    return ok({ assetId: asset?.id ?? null, state: asset?.state ?? null })
  }

  const expectedPath = parseLegacyStoragePath(actorId, photo.storagePath, photo.url)
  if (expectedPath === null) return invalidInput()

  const { data, error } = await service.rpc("media_register_legacy_photo_for_owner", {
    p_actor_id: actorId,
    p_photo_id: photoId,
  })
  if (error) throw error
  const envelope = data as Envelope | null
  const assetId = envelope?.ok === true ? envelope.data?.assetId : undefined
  if (typeof assetId !== "string") return data

  const asset = await readMediaAsset(service, assetId)
  if (asset && asset.state === "ready" && asset.bucket === "item-photos" && asset.object_path === expectedPath) {
    await writeRows(MIRROR_ASSET, { userId: actorId, photoId, assetId: asset.id, objectPath: asset.object_path })
  }
  return data
}

export default handler
