import { GraphDomainError, GraphUserMissingError, LOCK_OWNER, readRows, writeRows } from "@/lib/graph/tx"
import { pgTimestamp } from "@/lib/graph/mappers"
import { audienceRankCypher } from "@/lib/graph/audience"
import { ItemCapExceededError } from "@/lib/api/item-cap-error"
import type { ItemPatch } from "@/lib/item-patch"
import {
  GraphCheckViolationError,
  GraphNumericOverflowError,
  ItemNotFoundError,
  isUuid,
  type DeletedGraphPhoto,
  type ItemUpdatedAt,
} from "./types"

/**
 * Item edits for neo4j mode. Every statement is anchored on the acting user
 * (there is no RLS behind it). A patch is one auto-committed statement that
 * takes the account lock first, checks everything, then either applies all of
 * it with one `sharing_revision` bump or changes nothing.
 *
 * Re-implemented from Postgres:
 * - `sharing_private.guard_item_targets`: `box_id` and the wishlist target
 *   must be the user's boxes; a retarget saves (or clears)
 *   `wishlist_detached_visibility`; a wishlist retarget that widens the
 *   audience is `privacy_conflict`;
 * - `sharing_private.enforce_item_cap`: wishlist -> owned takes a capped slot
 *   (the cap itself comes from `public.item_cap_for_user` in Postgres, which
 *   also knows the subscription);
 * - `items_wishlist_target_requires_wishlist` (CHECK);
 * - `sharing_private.guard_photo_asset`: a photo's `asset_id` must be a ready
 *   `item-photos` asset of the owner whose object path is the photo's
 *   `storage_path` (read through `public.media_get_owned_asset`);
 * - the `update_items_updated_at` trigger and `numeric(10,2)` rounding.
 */

/** Just enough of a supabase-js client to call the Postgres functions the graph cannot answer. */
export interface RpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>
}

export interface GraphItemEditDeps {
  /** Service-role client, created only when a patch needs the cap or an asset check. */
  service: () => RpcClient
}

/** What PostgREST answers when a uuid column is given something that is not one. */
export class GraphInvalidUuidError extends Error {
  readonly code = "22P02"
  constructor(value: string) {
    super(`invalid input syntax for type uuid: "${value}"`)
    this.name = "GraphInvalidUuidError"
  }
}

const rank = audienceRankCypher
const lower = (id: string) => id.toLowerCase()

function requireUuid(value: string): string {
  if (!isUuid(value)) throw new GraphInvalidUuidError(value)
  return lower(value)
}

const MONEY_LIMIT = 1e8

/** A number as `numeric(10,2)` stores it: rounded half away from zero on its decimal text. */
export function toNumeric2(value: number): number {
  const negative = value < 0
  const text = String(Math.abs(value))
  let rounded: number
  if (/e/i.test(text)) {
    rounded = Math.round(Math.abs(value) * 100) / 100
  } else {
    const dot = text.indexOf(".")
    const whole = dot < 0 ? text : text.slice(0, dot)
    const fraction = dot < 0 ? "" : text.slice(dot + 1)
    const digits = (fraction + "000").slice(0, 3)
    rounded = Number(`${whole}.${digits.slice(0, 2)}`)
    if (digits.charAt(2) >= "5") rounded = Number((rounded + 0.01).toFixed(2))
  }
  if (rounded >= MONEY_LIMIT) throw new GraphNumericOverflowError()
  return negative && rounded !== 0 ? -rounded : rounded
}

const MONEY_KEYS = ["current_value", "acquisition_price", "expected_price"] as const
const PLAIN_KEYS = ["description", "thumbnail_url", "is_wishlist"] as const

interface PhotoUpdateSpec {
  id: string
  has_thumb: boolean
  is_thumbnail: boolean | null
  has_url: boolean
  url: string | null
  has_asset: boolean
  asset_id: string | null
  has_path: boolean
  storage_path: string | null
}

interface AssetCheck {
  ok?: boolean
  data?: { bucket?: string; objectPath?: string; state?: string }
}

/** `public.media_get_owned_asset` for each id: the object path of every ready `item-photos` asset the user owns. */
async function loadAssetPaths(deps: GraphItemEditDeps, userId: string, assetIds: string[]): Promise<Record<string, string>> {
  const paths: Record<string, string> = {}
  if (assetIds.length === 0) return paths
  const service = deps.service()
  const results = await Promise.all(
    assetIds.map((assetId) => service.rpc("media_get_owned_asset", { p_owner_id: userId, p_asset_id: assetId }))
  )
  results.forEach((result, index) => {
    if (result.error) throw result.error
    const envelope = result.data as AssetCheck | null
    const data = envelope?.ok ? envelope.data : undefined
    if (data && data.state === "ready" && data.bucket === "item-photos" && typeof data.objectPath === "string") {
      paths[assetIds[index]] = data.objectPath
    }
  })
  return paths
}

async function loadItemCap(deps: GraphItemEditDeps, userId: string): Promise<number | null> {
  const { data, error } = await deps.service().rpc("item_cap_for_user", { p_user_id: userId })
  if (error) throw error
  return data === null || data === undefined ? null : Number(data)
}

export interface GraphItemPatchOutcome {
  itemId: string
  operations: string[]
  /** Photos the patch removed, for the caller's storage clean-up. */
  deletedPhotos: DeletedGraphPhoto[]
  /** Asset ids a photo update replaced or cleared (only ids that changed), for the GC queue. */
  releasedAssetIds: string[]
}

/**
 * Apply an `ItemPatch` in one statement. Same inputs, checks, errors and end
 * state as `applySupabaseItemPatch`, except that it is atomic: where Postgres
 * would fail half way (an invalid photo asset after the scalar update, say)
 * nothing is written here.
 */
export async function applyGraphItemPatch(
  userId: string,
  patch: ItemPatch,
  deps: GraphItemEditDeps
): Promise<GraphItemPatchOutcome> {
  const itemId = requireUuid(String(patch.id))
  try {
    return await runGraphItemPatch(userId, itemId, patch, deps)
  } catch (error) {
    // Supabase mode looks the item up before it meets a bad tag id or an out-of-range number.
    if (error instanceof GraphInvalidUuidError || error instanceof GraphNumericOverflowError) {
      const found = await readRows(
        "MATCH (:User {id: $userId})-[:OWNS]->(i:Item {id: $itemId}) WHERE i.user_id = $userId RETURN i.id AS id",
        { userId, itemId }
      )
      if (found.length === 0) throw new ItemNotFoundError()
    }
    throw error
  }
}

async function runGraphItemPatch(
  userId: string,
  itemId: string,
  patch: ItemPatch,
  deps: GraphItemEditDeps
): Promise<GraphItemPatchOutcome> {

  const props: Record<string, unknown> = {}
  let hasScalars = false
  let nameRequired = false
  if (patch.name !== undefined) {
    hasScalars = true
    const name = typeof patch.name === "string" ? patch.name.trim() : ""
    if (!name) nameRequired = true
    props.name = name
  }
  PLAIN_KEYS.forEach((key) => {
    if (patch[key] !== undefined) {
      hasScalars = true
      props[key] = patch[key]
    }
  })
  MONEY_KEYS.forEach((key) => {
    const value = patch[key]
    if (value !== undefined) {
      hasScalars = true
      props[key] = value === null ? null : toNumeric2(value)
    }
  })

  const fields: Record<string, unknown> = {}
  if (patch.acquisition_date !== undefined) {
    hasScalars = true
    fields.acquisition_date = patch.acquisition_date
  }
  if (patch.box_id !== undefined) {
    hasScalars = true
    fields.box_id = patch.box_id === null ? null : requireUuid(patch.box_id)
  }
  if (patch.wishlist_target_box_id !== undefined) {
    hasScalars = true
    fields.wishlist_target_box_id =
      patch.wishlist_target_box_id === null ? null : requireUuid(patch.wishlist_target_box_id)
  }
  if (patch.is_wishlist !== undefined) fields.is_wishlist = patch.is_wishlist

  const photos = patch.photos
  const hasPhotoWork =
    !!photos &&
    ((photos.create?.length ?? 0) > 0 || (photos.update?.length ?? 0) > 0 || (photos.delete?.length ?? 0) > 0)

  const deleteIds = hasPhotoWork
    ? Array.from(new Set((photos!.delete ?? []).filter(Boolean))).map(requireUuid)
    : []
  const updates: PhotoUpdateSpec[] = hasPhotoWork
    ? (photos!.update ?? []).map((update) => {
        const hasAsset = update.asset_id !== undefined
        return {
          id: requireUuid(update.id),
          has_thumb: update.is_thumbnail !== undefined,
          is_thumbnail: update.is_thumbnail ?? null,
          has_url: update.url !== undefined,
          url: update.url ?? null,
          has_asset: hasAsset,
          asset_id: hasAsset && update.asset_id !== null ? requireUuid(update.asset_id!) : null,
          has_path: hasAsset && update.storage_path !== undefined,
          storage_path: update.storage_path ?? null,
        }
      })
    : []
  const creates = hasPhotoWork
    ? (photos!.create ?? []).map((photo, idx) => ({
        idx,
        url: photo.url,
        storage_path: photo.storage_path ?? null,
        asset_id: photo.asset_id == null ? null : requireUuid(photo.asset_id),
        is_thumbnail: photo.is_thumbnail ?? false,
      }))
    : []

  const hasTags = patch.tag_ids !== undefined
  const tagIds = hasTags ? Array.from(new Set(patch.tag_ids!)).map(requireUuid) : []

  const hasValue = patch.current_value !== undefined
  const currentValue = hasValue ? (patch.current_value ?? null) : null
  const storedValue = hasValue ? toNumeric2(currentValue ?? 0) : null

  const assetIds = Array.from(
    new Set(
      creates
        .map((photo) => photo.asset_id)
        .concat(updates.filter((update) => update.has_asset).map((update) => update.asset_id))
        .filter((id): id is string => id !== null)
    )
  )
  const [assetPaths, cap] = await Promise.all([
    loadAssetPaths(deps, userId, assetIds),
    patch.is_wishlist === false ? loadItemCap(deps, userId) : Promise.resolve(null),
  ])
  const createMediaInvalid = creates.some(
    (photo) => photo.asset_id !== null && (assetPaths[photo.asset_id] ?? null) !== photo.storage_path
  )
  const assetUpdates = updates.filter(
    (update) => update.has_asset && update.asset_id !== null && deleteIds.indexOf(update.id) < 0
  )

  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(i:Item {id: $itemId}) WHERE i.user_id = $userId
     OPTIONAL MATCH (i)-[:IN_BOX]->(oldBox:Box)
     OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(oldTarget:Box)
     OPTIONAL MATCH (owner)-[:OWNS]->(newBox:Box {id: $fields.box_id}) WHERE newBox.user_id = $userId
     OPTIONAL MATCH (owner)-[:OWNS]->(newTarget:Box {id: $fields.wishlist_target_box_id}) WHERE newTarget.user_id = $userId
     WITH owner, i, oldBox, oldTarget, newBox, newTarget,
       'box_id' IN keys($fields) AS setsBox,
       'wishlist_target_box_id' IN keys($fields) AS setsTarget,
       'is_wishlist' IN keys($fields) AS setsWishlist
     WITH owner, i, oldBox, newBox, oldTarget, newTarget, setsBox, setsTarget, setsWishlist,
       coalesce(i.is_wishlist, false) AS wasWishlist,
       CASE WHEN setsWishlist THEN $fields.is_wishlist ELSE coalesce(i.is_wishlist, false) END AS newIsWishlist,
       CASE WHEN setsBox THEN $fields.box_id ELSE oldBox.id END AS newBoxId,
       CASE WHEN setsTarget THEN $fields.wishlist_target_box_id ELSE oldTarget.id END AS newTargetId,
       CASE WHEN oldTarget IS NOT NULL THEN coalesce(oldTarget.wishlist_visibility, 'private')
         ELSE coalesce(i.wishlist_detached_visibility, owner.root_wishlist_visibility, 'private') END AS oldAudience
     WITH owner, i, newBox, newTarget, setsBox, setsTarget, setsWishlist, wasWishlist, newIsWishlist,
       newBoxId, newTargetId, oldAudience,
       coalesce(newTargetId, '') <> coalesce(oldTarget.id, '') AS targetChanged
     WITH owner, i, newBox, newTarget, setsBox, setsTarget, setsWishlist, wasWishlist, newIsWishlist,
       newBoxId, newTargetId, oldAudience, targetChanged,
       CASE WHEN NOT targetChanged THEN i.wishlist_detached_visibility
         WHEN newTargetId IS NULL THEN oldAudience ELSE null END AS newDetached
     WITH owner, i, newBox, newTarget, setsBox, setsTarget, setsWishlist, wasWishlist, newIsWishlist,
       newBoxId, newTargetId, oldAudience, targetChanged, newDetached,
       CASE WHEN newTargetId IS NOT NULL THEN coalesce(newTarget.wishlist_visibility, 'private')
         ELSE coalesce(newDetached, owner.root_wishlist_visibility, 'private') END AS newAudience,
       COUNT { MATCH (owner)-[:OWNS]->(x:Item) WHERE x.user_id = $userId AND NOT coalesce(x.is_wishlist, false) } AS ownedCount
     CALL (i) {
       UNWIND $assetUpdates AS u
       MATCH (i)-[:HAS_PHOTO]->(p:Photo {id: u.id})
       WITH u, CASE WHEN u.has_path THEN u.storage_path ELSE p.storage_path END AS finalPath
       RETURN count(CASE WHEN $assetPaths[u.asset_id] IS NULL OR finalPath IS NULL
         OR finalPath <> $assetPaths[u.asset_id] THEN 1 END) AS badUpdateMedia
     }
     WITH owner, i, newBox, newTarget, setsBox, setsTarget, newIsWishlist, newBoxId, newTargetId,
       targetChanged, newDetached,
       CASE
         WHEN i IS NULL THEN 'not_found'
         WHEN $nameRequired THEN 'name_required'
         WHEN $hasScalars AND setsBox AND $fields.box_id IS NOT NULL AND newBox IS NULL THEN 'invalid_collection_target'
         WHEN $hasScalars AND setsTarget AND $fields.wishlist_target_box_id IS NOT NULL AND newTarget IS NULL
           THEN 'invalid_wishlist_target'
         WHEN $hasScalars AND wasWishlist AND newIsWishlist AND targetChanged
           AND ${rank("newAudience")} > ${rank("oldAudience")} THEN 'privacy_conflict'
         WHEN setsWishlist AND wasWishlist AND NOT newIsWishlist AND $cap IS NOT NULL AND ownedCount >= $cap
           THEN 'cap:' + toString(ownedCount) + ':' + toString($cap)
         WHEN $hasScalars AND newTargetId IS NOT NULL AND NOT newIsWishlist THEN 'wishlist_target_requires_wishlist'
         WHEN badUpdateMedia > 0 OR $createMediaInvalid THEN 'invalid_media'
         ELSE 'ok'
       END AS status
     CALL (owner, i, newBox, newTarget, setsBox, setsTarget, newIsWishlist, newBoxId, targetChanged, newDetached, status) {
       UNWIND CASE WHEN status = 'ok' AND $hasScalars THEN [1] ELSE [] END AS _
       SET i += $props,
           i.acquisition_date = CASE WHEN 'acquisition_date' IN keys($fields)
             THEN date($fields.acquisition_date) ELSE i.acquisition_date END,
           i.wishlist_detached_visibility = newDetached
       WITH owner, i, newBox, newTarget, setsBox, setsTarget, newIsWishlist, newBoxId, targetChanged
       CALL (i, newBox, setsBox) {
         UNWIND CASE WHEN setsBox THEN [1] ELSE [] END AS _
         OPTIONAL MATCH (i)-[r:IN_BOX]->(:Box)
         DELETE r
         WITH DISTINCT i, newBox
         FOREACH (b IN CASE WHEN newBox IS NULL THEN [] ELSE [newBox] END | CREATE (i)-[:IN_BOX]->(b))
       }
       CALL (i, newTarget, targetChanged) {
         UNWIND CASE WHEN targetChanged THEN [1] ELSE [] END AS _
         OPTIONAL MATCH (i)-[r:WISHLIST_FOR]->(:Box)
         DELETE r
         WITH DISTINCT i, newTarget
         FOREACH (b IN CASE WHEN newTarget IS NULL THEN [] ELSE [newTarget] END | CREATE (i)-[:WISHLIST_FOR]->(b))
       }
       CALL (owner, i, newBoxId, newIsWishlist) {
         OPTIONAL MATCH (:User)-[r:ROOT_ITEM]->(i)
         DELETE r
         WITH DISTINCT owner, i, newBoxId, newIsWishlist
         FOREACH (_ IN CASE WHEN newBoxId IS NULL AND NOT newIsWishlist THEN [1] ELSE [] END |
           CREATE (owner)-[:ROOT_ITEM]->(i))
       }
     }
     CALL (i, status) {
       UNWIND CASE WHEN status = 'ok' THEN $deleteIds ELSE [] END AS photoId
       MATCH (i)-[:HAS_PHOTO]->(p:Photo {id: photoId})
       WITH p, {id: p.id, storage_path: p.storage_path, asset_id: p.asset_id} AS info
       DETACH DELETE p
       RETURN collect(info) AS deleted
     }
     CALL (i, status) {
       UNWIND CASE WHEN status = 'ok' THEN $updates ELSE [] END AS u
       MATCH (i)-[:HAS_PHOTO]->(p:Photo {id: u.id})
       // The asset this update replaces or clears, read before the SET (collect drops the nulls).
       WITH u, p, CASE WHEN u.has_asset AND p.asset_id IS NOT NULL AND p.asset_id <> coalesce(u.asset_id, '')
         THEN p.asset_id END AS replacedAsset
       SET p.is_thumbnail = CASE WHEN u.has_thumb THEN u.is_thumbnail ELSE p.is_thumbnail END,
           p.url = CASE WHEN u.has_url THEN u.url ELSE p.url END,
           p.asset_id = CASE WHEN u.has_asset THEN u.asset_id ELSE p.asset_id END,
           p.storage_path = CASE WHEN u.has_path THEN u.storage_path ELSE p.storage_path END
       RETURN count(p) AS photosUpdated, collect(DISTINCT replacedAsset) AS replacedAssets
     }
     CALL (i, status) {
       UNWIND CASE WHEN status = 'ok' THEN $creates ELSE [] END AS c
       // One microsecond apart, so reads ordered by (uploaded_at, id) keep the order they were sent in.
       CREATE (p:Photo {id: randomUUID(), url: c.url, is_thumbnail: c.is_thumbnail,
         uploaded_at: datetime() + duration({microseconds: c.idx})})
       SET p.storage_path = c.storage_path, p.asset_id = c.asset_id
       CREATE (i)-[:HAS_PHOTO]->(p)
       RETURN collect(p) AS created
     }
     CALL (i, status, created) {
       UNWIND CASE WHEN status = 'ok' AND $hasPhotoWork THEN [1] ELSE [] END AS _
       WITH i, COLLECT {
           MATCH (i)-[:HAS_PHOTO]->(p:Photo) WHERE NOT p IN created RETURN p ORDER BY p.uploaded_at, p.id
         } + created AS remaining
       WITH i, remaining, [p IN remaining WHERE p.is_thumbnail] AS thumbs
       FOREACH (extra IN CASE WHEN size(thumbs) > 1 THEN tail(thumbs) ELSE [] END | SET extra.is_thumbnail = false)
       WITH i, CASE WHEN size(thumbs) > 0 THEN head(thumbs) ELSE head(remaining) END AS thumb
       FOREACH (t IN CASE WHEN thumb IS NULL THEN [] ELSE [thumb] END | SET t.is_thumbnail = true)
       SET i.thumbnail_url = thumb.url
     }
     CALL (i, status) {
       UNWIND CASE WHEN status = 'ok' AND $hasTags THEN [1] ELSE [] END AS _
       MATCH (i)-[r:TAGGED]->(t:Tag) WHERE NOT t.id IN $tagIds
       DELETE r
       RETURN count(*) AS tagsRemoved
     }
     CALL (owner, i, status) {
       UNWIND CASE WHEN status = 'ok' AND $hasTags THEN $tagIds ELSE [] END AS tagId
       MATCH (owner)-[:OWNS]->(t:Tag {id: tagId})
       WHERE t.user_id = $userId AND NOT (i)-[:TAGGED]->(t)
       CREATE (i)-[:TAGGED]->(t)
       RETURN count(*) AS tagsAdded
     }
     CALL (i, status) {
       UNWIND CASE WHEN status = 'ok' AND $hasValue THEN [1] ELSE [] END AS _
       WITH i, head(COLLECT {
           MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN v.value ORDER BY v.recorded_at DESC LIMIT 1
         }) AS latest
       WITH i, latest
       WHERE (latest IS NULL) <> ($currentValue IS NULL)
         OR (latest IS NOT NULL AND $currentValue IS NOT NULL AND abs(latest - $currentValue) >= 1e-6)
       CREATE (v:ValuePoint {id: randomUUID(), value: $storedValue, recorded_at: datetime()})
       CREATE (i)-[:HAS_VALUE]->(v)
       RETURN count(*) AS valuesInserted
     }
     WITH owner, i, status, deleted, photosUpdated, replacedAssets, created, tagsRemoved, tagsAdded, valuesInserted,
       status = 'ok' AND ($hasScalars OR $hasPhotoWork) AS touched
     FOREACH (_ IN CASE WHEN touched THEN [1] ELSE [] END | SET i.updated_at = datetime())
     FOREACH (_ IN CASE WHEN touched OR tagsRemoved > 0 OR tagsAdded > 0 OR valuesInserted > 0 THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, deleted, photosUpdated, replacedAssets, size(created) AS photosCreated, tagsRemoved, tagsAdded, valuesInserted,
       COLLECT {
         MATCH (owner)-[:OWNS]->(:Item)-[:HAS_PHOTO]->(q:Photo)
         WHERE q.storage_path IN [d IN deleted WHERE d.storage_path IS NOT NULL | d.storage_path]
         RETURN DISTINCT q.storage_path
       } AS stillReferenced`,
    {
      userId,
      itemId,
      props,
      fields,
      hasScalars,
      nameRequired,
      hasPhotoWork,
      deleteIds,
      updates,
      creates,
      assetUpdates,
      assetPaths,
      createMediaInvalid,
      cap,
      hasTags,
      tagIds,
      hasValue,
      currentValue,
      storedValue,
    }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const row = rows[0]
  const status = row.status as string
  if (status === "not_found") throw new ItemNotFoundError()
  if (status === "name_required") throw new Error("Name is required")
  if (status === "invalid_collection_target") throw new GraphCheckViolationError("invalid collection target")
  if (status === "invalid_wishlist_target") throw new GraphCheckViolationError("invalid wishlist target")
  if (status === "privacy_conflict") throw new GraphDomainError("privacy_conflict")
  if (status === "wishlist_target_requires_wishlist") {
    throw new GraphCheckViolationError(
      'new row for relation "items" violates check constraint "items_wishlist_target_requires_wishlist"'
    )
  }
  if (status === "invalid_media") throw new GraphCheckViolationError("invalid media reference")
  if (status.indexOf("cap:") === 0) {
    const parts = status.split(":")
    throw new ItemCapExceededError(Number(parts[1]), Number(parts[2]))
  }
  if (status !== "ok") throw new Error(`Unexpected item patch status: ${status}`)

  const stillReferenced = new Set((row.stillReferenced as string[] | null) ?? [])
  const deletedPhotos = ((row.deleted as Record<string, unknown>[] | null) ?? []).map(
    (info): DeletedGraphPhoto => {
      const path = (info.storage_path as string | null | undefined) ?? null
      return {
        id: info.id as string,
        storage_path: path,
        asset_id: (info.asset_id as string | null | undefined) ?? null,
        path_still_referenced: path !== null && stillReferenced.has(path),
      }
    }
  )

  const count = (value: unknown) => Number(value ?? 0)
  const operations: string[] = []
  if (hasScalars) operations.push("updated item scalars")
  if (deleteIds.length > 0) operations.push(`deleted ${deletedPhotos.length} photo(s)`)
  if (updates.length > 0) operations.push(`updated ${updates.length} photo(s)`)
  if (creates.length > 0) operations.push(`inserted ${count(row.photosCreated)} photo(s)`)
  if (count(row.tagsRemoved) > 0) operations.push(`removed ${count(row.tagsRemoved)} tag(s)`)
  if (count(row.tagsAdded) > 0) operations.push(`inserted ${count(row.tagsAdded)} item_tag association(s)`)
  if (count(row.valuesInserted) > 0) operations.push("inserted 1 value_history record(s)")
  if (operations.length === 0) operations.push("no changes")

  const releasedAssetIds = ((row.replacedAssets as unknown[] | null) ?? []).filter(
    (id): id is string => typeof id === "string" && id !== ""
  )

  return { itemId, operations, deletedPhotos, releasedAssetIds }
}

/**
 * Delete one of the user's photos. Returns null (and changes nothing) when no
 * photo with that id belongs to one of the user's items.
 */
export async function deleteGraphPhoto(userId: string, photoId: string): Promise<DeletedGraphPhoto | null> {
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(i:Item)-[:HAS_PHOTO]->(p:Photo {id: $photoId}) WHERE i.user_id = $userId
     WITH owner, p,
       CASE WHEN p IS NULL THEN null ELSE {id: p.id, storage_path: p.storage_path, asset_id: p.asset_id} END AS info
     FOREACH (x IN CASE WHEN p IS NULL THEN [] ELSE [p] END | DETACH DELETE x)
     FOREACH (_ IN CASE WHEN p IS NULL THEN [] ELSE [1] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     WITH owner, info
     RETURN info,
       info IS NOT NULL AND info.storage_path IS NOT NULL AND EXISTS {
         MATCH (owner)-[:OWNS]->(:Item)-[:HAS_PHOTO]->(q:Photo) WHERE q.storage_path = info.storage_path
       } AS stillReferenced`,
    { userId, photoId: lower(photoId) }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const info = rows[0].info as Record<string, unknown> | null
  if (!info) return null
  return {
    id: info.id as string,
    storage_path: (info.storage_path as string | null | undefined) ?? null,
    asset_id: (info.asset_id as string | null | undefined) ?? null,
    path_still_referenced: rows[0].stillReferenced === true,
  }
}

/** The suggestion apply routes' read: the user's owned (or wishlist) items among `ids`, with `updated_at` as PostgREST prints it. */
export async function listGraphItemUpdatedAt(
  userId: string,
  ids: string[],
  isWishlist: boolean
): Promise<ItemUpdatedAt[]> {
  const unique = Array.from(new Set(ids.filter(isUuid).map(lower)))
  if (unique.length === 0) return []
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     WHERE i.id IN $ids AND i.user_id = $userId AND coalesce(i.is_wishlist, false) = $isWishlist
     RETURN i.id AS id, i.updated_at AS updated_at`,
    { userId, ids: unique, isWishlist }
  )
  return rows.map((row) => ({ id: row.id as string, updated_at: pgTimestamp(row.updated_at) as string }))
}

/** Name of one of the user's boxes, or null. The item dialog shows it for the wishlist target. */
export async function getGraphOwnedBoxName(userId: string, boxId: string): Promise<string | null> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(b:Box {id: $boxId}) WHERE b.user_id = $userId RETURN b.name AS name`,
    { userId, boxId: lower(boxId) }
  )
  return rows.length > 0 ? ((rows[0].name as string | null) ?? null) : null
}
