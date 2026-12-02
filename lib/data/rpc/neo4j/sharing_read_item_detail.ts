import { pgDate, pgTimestamp } from "@/lib/graph/mappers"
import { readRows } from "@/lib/graph/tx"
import { ok, type GraphRpcHandler } from "./shared"
import {
  PAGE_LIMIT,
  THUMBNAIL_REFERENCE,
  bigintArg,
  contextCypher,
  cursorReset,
  invalidInput,
  isJsonObject,
  jsonbArg,
  notFound,
  parseTimestamptz,
  parseUuid,
  requireArgs,
  textArg,
  uuidArg,
  visibleTo,
} from "./sharing_visibility"

/**
 * Neo4j port of `public.sharing_read_item_detail(p_owner_id, p_viewer_id,
 * p_item_id, p_surface, p_photos_after_key, p_expected_revision)` (final
 * definition: `20260908150000_audience_ceiling.sql`).
 *
 * One item the viewer may see on the `items` surface (an owned item at a
 * visible root or in a visible box) or the `wishlist` surface (a wishlist item
 * whose audience admits the viewer), with the same projection as the page rows
 * and a keyset page of 21 photos by `uploaded_at, id`. Tags are never exposed.
 * One read statement.
 */

const STATEMENT = `${contextCypher("OPTIONAL MATCH (owner:User {id: $ownerId})")}
OPTIONAL MATCH (i:Item {id: $itemId, user_id: $ownerId})
OPTIONAL MATCH (i)-[:IN_BOX]->(box:Box {user_id: $ownerId})
OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box {user_id: $ownerId})
WITH owner, category, ok, i, box, target,
  ok AND $run AND i IS NOT NULL AND CASE
    WHEN $surface = 'wishlist' THEN coalesce(i.is_wishlist, false) AND ${visibleTo(
      "CASE WHEN target IS NOT NULL THEN target.wishlist_visibility ELSE coalesce(i.wishlist_detached_visibility, owner.root_wishlist_visibility) END"
    )}
    ELSE NOT coalesce(i.is_wishlist, false) AND CASE
      WHEN box IS NULL THEN ${visibleTo("owner.root_collection_visibility")}
      ELSE ${visibleTo("box.collection_visibility")} END
  END AS found
WITH owner, category, ok, found, i, box, target,
  CASE WHEN NOT found THEN false
    WHEN coalesce(i.is_wishlist, false) THEN false
    WHEN box IS NULL THEN coalesce(owner.root_share_financials, false)
    ELSE coalesce(box.share_financials, false) END AS share
RETURN ok, category, found, toString(owner.sharing_revision) AS revision,
  CASE WHEN found THEN {
    id: i.id, name: i.name, description: i.description,
    thumbnailReferenceId: ${THUMBNAIL_REFERENCE},
    expectedPrice: i.expected_price,
    visibleTarget: CASE WHEN target IS NOT NULL AND ${visibleTo("target.collection_visibility")}
      THEN {id: target.id, name: target.name} END,
    currentValue: CASE WHEN share THEN i.current_value END,
    acquisitionPrice: CASE WHEN share THEN i.acquisition_price END,
    acquisitionDate: CASE WHEN share THEN i.acquisition_date END
  } END AS item,
  CASE WHEN found AND NOT $photosInvalid THEN COLLECT {
    MATCH (i)-[:HAS_PHOTO]->(p:Photo)
    WHERE $afterId IS NULL OR p.uploaded_at > datetime($afterValue)
      OR (p.uploaded_at = datetime($afterValue) AND p.id > $afterId)
    WITH p ORDER BY p.uploaded_at, p.id LIMIT ${PAGE_LIMIT}
    RETURN {id: p.id, uploadedAt: p.uploaded_at}
  } ELSE [] END AS photos`

type PhotoKey = { id: string; value: string }

/** The SQL's photo key checks and casts; null when the key would be `invalid_input`. */
function parsePhotoKey(key: unknown): PhotoKey | null {
  if (!isJsonObject(key) || typeof key.id !== "string" || typeof key.value !== "string") return null
  const id = parseUuid(key.id)
  const value = parseTimestamptz(key.value)
  return id === null || value === null ? null : { id, value }
}

const handler: GraphRpcHandler = async (args) => {
  requireArgs("sharing_read_item_detail", args, ["p_owner_id", "p_viewer_id", "p_item_id", "p_surface"])
  // PostgREST casts every argument before the function body runs.
  const ownerId = uuidArg(args.p_owner_id)
  const viewerId = uuidArg(args.p_viewer_id)
  const itemId = uuidArg(args.p_item_id)
  const surfaceText = textArg(args.p_surface)
  const rawKey = jsonbArg(args.p_photos_after_key)
  const expectedRevision = bigintArg(args.p_expected_revision)
  if (ownerId === null) return notFound()

  const surface = surfaceText === "items" || surfaceText === "wishlist" ? surfaceText : null
  const inputValid = surface !== null && itemId !== null
  const photoKey = rawKey === null ? null : parsePhotoKey(rawKey)
  const photosInvalid = rawKey !== null && photoKey === null

  const [row] = await readRows(STATEMENT, {
    ownerId,
    viewerId,
    itemId,
    surface,
    run: inputValid,
    photosInvalid,
    afterId: photoKey?.id ?? null,
    afterValue: photoKey?.value ?? null,
  })
  if (!row || row.ok !== true) return notFound()
  const revision = (row.revision as string | null) ?? null
  if (expectedRevision !== null && revision !== null && expectedRevision !== revision) return cursorReset()
  if (!inputValid) return invalidInput()
  if (row.found !== true) return notFound()
  if (photosInvalid) return invalidInput()

  const entry = row.item as Record<string, unknown>
  const projection: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    description: entry.description ?? null,
    thumbnail: null,
    thumbnailReferenceId: entry.thumbnailReferenceId ?? null,
  }
  if (surface === "wishlist") {
    projection.expectedPrice = entry.expectedPrice ?? null
    projection.visibleTarget = entry.visibleTarget ?? null
  } else {
    projection.currentValue = entry.currentValue ?? null
    projection.acquisitionPrice = entry.acquisitionPrice ?? null
    projection.acquisitionDate = pgDate(entry.acquisitionDate)
  }
  const photos = ((row.photos as Record<string, unknown>[] | null) ?? []).map((photo) => ({
    referenceId: photo.id,
    key: { id: photo.id, value: pgTimestamp(photo.uploadedAt) },
  }))
  return ok({ item: projection, photos, revision, viewerCategory: row.category })
}

export default handler
