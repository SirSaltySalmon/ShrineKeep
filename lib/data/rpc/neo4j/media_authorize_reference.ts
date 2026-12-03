import type { SupabaseClient } from "@supabase/supabase-js"
import { readRows } from "@/lib/graph/tx"
import {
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
 * Neo4j port of `public.media_authorize_reference(p_kind, p_reference_id, p_viewer_id)`
 * (`20260907160500_media_lifecycle.sql`), the public media read.
 *
 * Who may see the reference is decided from the graph with the SQL's rules:
 * - avatar: the owner is publishable (not a sandbox, public access not
 *   disabled) and no block exists either way between viewer and owner;
 * - photo on a collection item (`owned_item_is_visible`, final definition in
 *   `20260908150000_audience_ceiling.sql`): `audience_allows` over its box's
 *   `collection_visibility`, or the owner's root collection audience for an
 *   item in no box;
 * - photo on a wishlist item (`wishlist_item_is_visible`): the target box's
 *   `wishlist_visibility`, or for a detached item its saved
 *   `wishlist_detached_visibility`, else the owner's root wishlist audience.
 * `audience_allows` is: owner publishable, not blocked, and `public`, or
 * `friends` for the owner or an accepted friend. Anything the viewer may not
 * see is `not_found`, the same answer as a missing reference.
 *
 * The asset row (state, bucket, path) stays in Postgres and is read by id.
 */

/** One statement: the photo, its owner and whether `$viewerId` may see it. Starts at the unique `Photo.id`. */
const PHOTO_VISIBILITY = `
MATCH (i:Item)-[:HAS_PHOTO]->(p:Photo {id: $photoId})
MATCH (owner:User {id: i.user_id})-[:OWNS]->(i)
OPTIONAL MATCH (i)-[:IN_BOX]->(box:Box)
OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box)
WITH p, i, owner, box, target,
  owner.is_sandbox = false AND owner.public_access_disabled_at IS NULL AS publishable,
  $viewerId IS NOT NULL AND EXISTS { MATCH (owner)-[:BLOCKS]-(:User {id: $viewerId}) } AS blocked,
  $viewerId IS NOT NULL AND EXISTS { MATCH (owner)-[:FRIENDS_WITH]-(:User {id: $viewerId}) } AS friends
WITH p, owner, publishable, blocked, friends,
  CASE
    WHEN i.is_wishlist = true THEN
      CASE WHEN target IS NULL THEN coalesce(i.wishlist_detached_visibility, owner.root_wishlist_visibility, 'private')
           WHEN target.user_id = owner.id THEN coalesce(target.wishlist_visibility, 'private')
           ELSE 'private' END
    WHEN box IS NULL THEN coalesce(owner.root_collection_visibility, 'private')
    WHEN box.user_id = owner.id THEN box.collection_visibility
    ELSE null
  END AS audience
RETURN p {.id, .url, .storage_path, .asset_id} AS photo, owner.id AS ownerId,
  coalesce(publishable AND NOT blocked AND (audience = 'public' OR (audience = 'friends' AND ($viewerId = owner.id OR friends))), false) AS visible
LIMIT 1`

const AVATAR_VISIBILITY = `
MATCH (owner:User {id: $ownerId})
RETURN coalesce(owner.is_sandbox = false AND owner.public_access_disabled_at IS NULL
  AND NOT ($viewerId IS NOT NULL AND EXISTS { MATCH (owner)-[:BLOCKS]-(:User {id: $viewerId}) }), false) AS visible`

/**
 * An owner with no graph node yet (signed up after the import and not seen by
 * a neo4j-mode request) has no blocks in the graph either; publishability then
 * comes from the Postgres `users` row, which `ensureGraphUser` would copy.
 */
async function publishableInPostgres(service: SupabaseClient, ownerId: string): Promise<boolean> {
  const { data, error } = await service
    .from("users")
    .select("is_sandbox, public_access_disabled_at")
    .eq("id", ownerId)
    .maybeSingle()
  if (error) throw error
  const row = data as { is_sandbox?: boolean; public_access_disabled_at?: string | null } | null
  return row !== null && row.is_sandbox === false && !row.public_access_disabled_at
}

const handler: GraphRpcHandler = async (args) => {
  const referenceId = uuidArg(args.p_reference_id)
  const viewerId = uuidArg(args.p_viewer_id)
  const kind = args.p_kind
  if (kind !== "photo" && kind !== "avatar") return invalidInput()
  if (referenceId === null) return invalidInput()

  if (kind === "avatar") {
    const rows = await readRows(AVATAR_VISIBILITY, { ownerId: referenceId, viewerId })
    const service = await mediaServiceClient()
    const visible = rows.length > 0 ? rows[0].visible === true : await publishableInPostgres(service, referenceId)
    if (!visible) return notFound()
    const asset = await readAvatarAsset(service, referenceId)
    if (!asset || asset.state !== "ready") return notFound()
    return uploadedEnvelope(referenceId, asset)
  }

  const rows = await readRows(PHOTO_VISIBILITY, { photoId: referenceId, viewerId })
  const row = rows[0]
  if (!row || row.visible !== true) return notFound()
  return photoEnvelope(row.photo as Parameters<typeof photoEnvelope>[0], row.ownerId as string)
}

export default handler
