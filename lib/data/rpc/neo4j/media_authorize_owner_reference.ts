import { readRows } from "@/lib/graph/tx"
import {
  authenticationRequired,
  invalidInput,
  mediaServiceClient,
  notFound,
  photoEnvelope,
  readAvatarAsset,
  uploadedEnvelope,
  uuidArg,
} from "./media_shared"
import type { GraphRpcHandler } from "./shared"

/**
 * Neo4j port of `public.media_authorize_owner_reference(p_kind, p_reference_id, p_actor_id)`
 * (`20260907174306_sharing_owner_media_and_ownership.sql`), the owner Dashboard
 * read: no audience rules, only ownership. A photo must hang off an item the
 * actor owns in the graph; an avatar must be the actor's own. Anything else is
 * `not_found`. The asset row stays in Postgres.
 */

/** Anchored on the actor: their item, then the photo by its unique id. */
const OWNED_PHOTO = `
MATCH (:User {id: $actorId})-[:OWNS]->(i:Item {user_id: $actorId})-[:HAS_PHOTO]->(p:Photo {id: $photoId})
RETURN p {.id, .url, .storage_path, .asset_id} AS photo
LIMIT 1`

const handler: GraphRpcHandler = async (args) => {
  const referenceId = uuidArg(args.p_reference_id)
  const actorId = uuidArg(args.p_actor_id)
  const kind = args.p_kind
  if (actorId === null) return authenticationRequired()
  if (kind !== "photo" && kind !== "avatar") return invalidInput()
  if (referenceId === null) return invalidInput()

  if (kind === "avatar") {
    if (referenceId !== actorId) return notFound()
    const asset = await readAvatarAsset(await mediaServiceClient(), actorId)
    if (!asset || asset.state !== "ready") return notFound()
    return uploadedEnvelope(actorId, asset)
  }

  const rows = await readRows(OWNED_PHOTO, { actorId, photoId: referenceId })
  if (rows.length === 0) return notFound()
  return photoEnvelope(rows[0].photo as Parameters<typeof photoEnvelope>[0], actorId)
}

export default handler
