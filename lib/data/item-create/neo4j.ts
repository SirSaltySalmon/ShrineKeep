import { GraphDomainError, GraphUserMissingError, LOCK_OWNER, readRows, writeRows } from "@/lib/graph/tx"
import { buildPhotosInsertData, buildValueHistoryInsertData } from "./build"
import { isUuid, PostgresLikeError, type CreateItemInput, type ExistingItemMatchRow } from "./types"

/**
 * Item creation for neo4j mode. One auto-committed statement per batch takes
 * the account lock, counts the owner's collection items for the free-tier
 * cap, checks every box target, then creates the items with their photos,
 * value points and tag links and bumps `sharing_revision` once. When a check
 * fails nothing is written and the revision does not move.
 *
 * Re-implemented from Postgres: the column types (uuid, numeric(10,2),
 * integer, date), the `items_wishlist_target_requires_wishlist` check,
 * `sharing_private.guard_item_targets` (box and wishlist target must be the
 * owner's; clients cannot set `wishlist_detached_visibility`),
 * `sharing_private.enforce_item_cap` (collection items only, counted under
 * the account lock) and `sharing_private.guard_photo_asset` (checked through
 * `media_get_owned_asset`, which stays on Postgres).
 */

/** The transport `getBackendRpc` returns: `media_get_owned_asset` passes through to Postgres. */
export type AssetRpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>

const ITEM_COLUMNS = new Set([
  "name",
  "description",
  "current_value",
  "acquisition_date",
  "acquisition_price",
  "expected_price",
  "thumbnail_url",
  "box_id",
  "wishlist_target_box_id",
  "user_id",
  "is_wishlist",
  "position",
  // Accepted and ignored: guard_item_targets clears it on every client insert.
  "wishlist_detached_visibility",
])

const INT4_MIN = -2147483648
const INT4_MAX = 2147483647

function badUuid(value: unknown): PostgresLikeError {
  return new PostgresLikeError("22P02", `invalid input syntax for type uuid: "${String(value)}"`)
}

/** A uuid column value: null, or a UUID compared lower-case (Postgres ignores case). */
function uuidOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (!isUuid(value)) throw badUuid(value)
  return value.toLowerCase()
}

/**
 * A `numeric(10,2)` value as Postgres stores it: rounded half away from zero
 * to two places from the decimal text supabase-js sends, and rejected when it
 * needs more than eight integer digits.
 */
export function pgMoney(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PostgresLikeError("22P02", `invalid input syntax for type numeric: "${String(value)}"`)
  }
  const text = String(value)
  let rounded: number
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text)
  if (match) {
    const fraction = (match[3] ?? "").padEnd(3, "0")
    let cents = Number(match[2]) * 100 + Number(fraction.slice(0, 2))
    if (Number(fraction[2]) >= 5) cents += 1
    rounded = (match[1] === "-" ? -cents : cents) / 100
  } else {
    // Exponent notation: far from the two-decimal boundary in practice.
    rounded = Math.sign(value) * (Math.round(Math.abs(value) * 100) / 100)
  }
  if (Math.abs(rounded) >= 1e8) {
    throw new PostgresLikeError("22003", "numeric field overflow")
  }
  // Avoid -0, which Postgres prints as 0.
  return rounded === 0 ? 0 : rounded
}

function pgInteger(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PostgresLikeError("22P02", `invalid input syntax for type integer: "${String(value)}"`)
  }
  if (value < INT4_MIN || value > INT4_MAX) {
    throw new PostgresLikeError("22003", `value "${String(value)}" is out of range for type integer`)
  }
  return value
}

const pad2 = (value: number) => String(value).padStart(2, "0")

/** `YYYY-MM-DD` of a parsed non-ISO literal. JavaScript reads those in local time, as their calendar day. */
function localDay(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** A real calendar day (`Date.parse` rolls 2026-02-30 over instead of failing). */
function isCalendarDay(ymd: string): boolean {
  const [year, month, day] = ymd.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/**
 * A `date` value as `YYYY-MM-DD`. Postgres drops any time part of a timestamp
 * literal and reads other common forms ("2026/01/02", "Jan 2 2026") too.
 */
export function pgDateText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  const iso = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(text)
  if (iso) {
    if (isCalendarDay(iso[1])) return iso[1]
  } else if (!Number.isNaN(Date.parse(text))) {
    return localDay(new Date(text))
  }
  throw new PostgresLikeError("22007", `invalid input syntax for type date: "${text}"`)
}

/**
 * A `timestamptz` literal Cypher's `datetime()` can parse, or null for "now".
 * ISO text keeps its precision (microseconds included) and offset; no offset
 * means UTC, the API's session time zone. Other forms go through `Date`.
 */
export function pgTimestampText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(
    text
  )
  if (iso && isCalendarDay(iso[1])) {
    const time = iso[2] ?? "00:00:00"
    let offset = (iso[3] ?? "Z").toUpperCase()
    if (offset !== "Z") {
      const digits = offset.slice(1).replace(":", "")
      offset = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2) || "00"}`
    }
    return `${iso[1]}T${time}${offset}`
  }
  if (!iso && !Number.isNaN(Date.parse(text))) return new Date(text).toISOString()
  throw new PostgresLikeError("22007", `invalid input syntax for type timestamp with time zone: "${text}"`)
}

function textOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === "string" ? value : String(value)
}

function notNull(column: string, relation: string): PostgresLikeError {
  return new PostgresLikeError(
    "23502",
    `null value in column "${column}" of relation "${relation}" violates not-null constraint`
  )
}

interface GraphItemSpec {
  idx: number
  name: string
  description: string | null
  thumbnail_url: string | null
  current_value: number | null
  acquisition_date: string | null
  acquisition_price: number | null
  expected_price: number | null
  is_wishlist: boolean
  position: number | null
  box_id: string | null
  target_id: string | null
  photos: { url: string; storage_path: string | null; asset_id: string | null; is_thumbnail: boolean }[]
  /** Exactly as sent: the Supabase path links a tag only when the request spells its id as stored (lower-case). */
  tag_ids: string[]
  values: { value: number; recorded_at: string | null }[]
}

/**
 * Every key any row of a batch has. supabase-js sends a batch insert with this
 * list as `?columns=`, and PostgREST then writes NULL (not the column default)
 * for a listed column a row leaves out; a column no row names gets its default.
 */
function batchColumns(rows: object[]): Set<string> {
  const columns = new Set<string>()
  rows.forEach((row) => Object.keys(row).forEach((key) => columns.add(key)))
  return columns
}

/** A row's value for a column the way that batch insert stores it. */
function batchValue(row: Record<string, unknown>, columns: Set<string>, column: string, fallback: unknown): unknown {
  if (!columns.has(column)) return fallback
  const value = row[column]
  return value === undefined ? null : value
}

/**
 * Turn `createItems` inputs into statement parameters, rejecting what Postgres
 * would reject before any trigger runs (row-level security on `user_id`,
 * unknown columns, column types, not-null columns). Missing columns follow the
 * batch rule above, so `position` is 0 only when no item in the batch names it.
 *
 * Postgres inserts the items, then photos, value history and tag links, each
 * as its own statement, so a photo or value row it rejects leaves the items
 * behind; here the whole batch is refused instead.
 */
export function prepareGraphItemSpecs(userId: string, items: CreateItemInput[]): GraphItemSpec[] {
  const itemColumns = batchColumns(items.map((item) => item.itemData))
  itemColumns.forEach((key) => {
    if (!ITEM_COLUMNS.has(key)) {
      throw new PostgresLikeError("PGRST204", `Could not find the '${key}' column of 'items' in the schema cache`)
    }
  })
  const photoRows = items.map((item) => buildPhotosInsertData("", item.photos ?? []))
  const photoColumns = batchColumns(([] as object[]).concat(...photoRows))
  const valueRows = items.map((item) => buildValueHistoryInsertData("", item.valueHistory, item.currentValue))
  const valueColumns = batchColumns(([] as object[]).concat(...valueRows))

  return items.map((item, idx) => {
    const data = item.itemData
    const column = (name: string, fallback: unknown = null) => batchValue(data, itemColumns, name, fallback)
    // guard_item_targets: an authenticated client writes only its own rows.
    const owner = column("user_id", userId)
    if (owner === null || String(owner).toLowerCase() !== userId.toLowerCase()) {
      throw new PostgresLikeError("42501", "invalid owner")
    }
    const name = column("name")
    if (name === null) throw notNull("name", "items")
    const isWishlist = column("is_wishlist", false)
    if (isWishlist === null) throw notNull("is_wishlist", "items")

    const photos = photoRows[idx].map((photo) => {
      const row = photo as unknown as Record<string, unknown>
      const url = batchValue(row, photoColumns, "url", null)
      if (url === null) throw notNull("url", "photos")
      const isThumbnail = batchValue(row, photoColumns, "is_thumbnail", false)
      if (isThumbnail === null) throw notNull("is_thumbnail", "photos")
      return {
        url: textOrNull(url) as string,
        storage_path: textOrNull(batchValue(row, photoColumns, "storage_path", null)),
        asset_id: uuidOrNull(batchValue(row, photoColumns, "asset_id", null)),
        is_thumbnail: isThumbnail === true,
      }
    })
    const values = valueRows[idx].map((point) => {
      const row = point as unknown as Record<string, unknown>
      const value = pgMoney(batchValue(row, valueColumns, "value", null))
      if (value === null) throw notNull("value", "value_history")
      // A listed `recorded_at` left out of this row is NULL, which the column refuses.
      const recordedAt = batchValue(row, valueColumns, "recorded_at", undefined)
      if (recordedAt === null) throw notNull("recorded_at", "value_history")
      return { value, recorded_at: pgTimestampText(recordedAt) }
    })
    const tagIds = Array.from(new Set(item.tagIds ?? []))
    for (const tagId of tagIds) if (!isUuid(tagId)) throw badUuid(tagId)

    return {
      idx,
      name: textOrNull(name) as string,
      description: textOrNull(column("description")),
      thumbnail_url: textOrNull(column("thumbnail_url")),
      current_value: pgMoney(column("current_value")),
      acquisition_date: pgDateText(column("acquisition_date")),
      acquisition_price: pgMoney(column("acquisition_price")),
      expected_price: pgMoney(column("expected_price")),
      is_wishlist: isWishlist === true,
      position: pgInteger(column("position", 0)),
      box_id: uuidOrNull(column("box_id")),
      target_id: uuidOrNull(column("wishlist_target_box_id")),
      photos,
      tag_ids: tagIds,
      values,
    }
  })
}

/**
 * `sharing_private.guard_photo_asset` for neo4j mode: a photo that names an
 * asset must point at a ready `item-photos` asset owned by the user, at the
 * same object path. Asked of Postgres through `media_get_owned_asset` (the
 * asset registry stays there), one call per distinct asset.
 */
export async function assertGraphPhotoAssets(rpc: AssetRpc, userId: string, specs: GraphItemSpec[]): Promise<void> {
  const paths: Record<string, (string | null)[]> = {}
  specs.forEach((spec) =>
    spec.photos.forEach((photo) => {
      if (photo.asset_id === null) return
      ;(paths[photo.asset_id] = paths[photo.asset_id] ?? []).push(photo.storage_path)
    })
  )
  const assetIds = Object.keys(paths)
  await Promise.all(
    assetIds.map(async (assetId) => {
      const { data, error } = await rpc("media_get_owned_asset", { p_owner_id: userId, p_asset_id: assetId })
      if (error) throw error
      const envelope = data as { ok?: boolean; data?: { bucket?: string; objectPath?: string; state?: string } } | null
      const asset = envelope?.ok === true ? envelope.data : undefined
      const valid =
        asset !== undefined &&
        asset.state === "ready" &&
        asset.bucket === "item-photos" &&
        paths[assetId].every((path) => path === (asset.objectPath ?? null))
      if (!valid) throw new PostgresLikeError("23514", "invalid media reference")
    })
  )
}

export interface GraphCreateOutcome {
  itemIds: string[]
  /** Distinct owned tags among the requested ids, as `validateTags` counts them. */
  validatedTags: number
  photos: number
  valuePoints: number
  tagLinks: number
}

/**
 * Create a batch of items in one statement. `cap` is the user's effective cap
 * (null when uncapped; it comes from billing, which stays on Postgres). The
 * count of the owner's collection items and the inserts run under the same
 * account lock, so two concurrent creates cannot both take the last slot.
 * Returns the new ids in input order.
 */
export async function createGraphItems(
  userId: string,
  specs: GraphItemSpec[],
  cap: number | null
): Promise<GraphCreateOutcome> {
  if (specs.length === 0) return { itemIds: [], validatedTags: 0, photos: 0, valuePoints: 0, tagLinks: 0 }
  const boxIds = Array.from(
    new Set(
      specs
        .map((spec) => spec.box_id)
        .concat(specs.map((spec) => spec.target_id))
        .filter((id): id is string => id !== null)
    )
  )
  const allTagIds: string[] = []
  specs.forEach((spec) => spec.tag_ids.forEach((id) => allTagIds.push(id.toLowerCase())))
  const newCollection = specs.filter((spec) => !spec.is_wishlist).length

  const rows = await writeRows(
    `${LOCK_OWNER}
     WITH owner, COUNT { MATCH (owner)-[:OWNS]->(x:Item) WHERE x.user_id = $userId AND NOT coalesce(x.is_wishlist, false) } AS ownedCount
     OPTIONAL MATCH (b:Box) WHERE b.id IN $boxIds AND b.user_id = $userId AND (owner)-[:OWNS]->(b)
     WITH owner, ownedCount, collect(DISTINCT b.id) AS ownedBoxIds
     WITH owner, ownedCount,
       CASE
         WHEN $cap IS NOT NULL AND $newCollection > 0 AND ownedCount + $newCollection > $cap THEN 'cap'
         ELSE coalesce(head([s IN $specs WHERE
             (s.box_id IS NOT NULL AND NOT s.box_id IN ownedBoxIds)
             OR (s.target_id IS NOT NULL AND NOT s.target_id IN ownedBoxIds)
             OR (s.target_id IS NOT NULL AND NOT s.is_wishlist) |
           CASE
             WHEN s.box_id IS NOT NULL AND NOT s.box_id IN ownedBoxIds THEN 'invalid collection target'
             WHEN s.target_id IS NOT NULL AND NOT s.target_id IN ownedBoxIds THEN 'invalid wishlist target'
             ELSE 'wishlist_target_requires_wishlist'
           END]), 'ok')
       END AS status
     CALL (owner, status) {
       UNWIND CASE WHEN status = 'ok' THEN $specs ELSE [] END AS s
       OPTIONAL MATCH (owner)-[:OWNS]->(box:Box {id: s.box_id})
       OPTIONAL MATCH (owner)-[:OWNS]->(target:Box {id: s.target_id})
       CREATE (i:Item {
         id: randomUUID(),
         user_id: owner.id,
         name: s.name,
         is_wishlist: s.is_wishlist,
         position: toInteger(s.position),
         created_at: datetime(),
         updated_at: datetime()
       })
       SET i.description = s.description,
           i.thumbnail_url = s.thumbnail_url,
           i.current_value = s.current_value,
           i.acquisition_date = CASE WHEN s.acquisition_date IS NULL THEN null ELSE date(s.acquisition_date) END,
           i.acquisition_price = s.acquisition_price,
           i.expected_price = s.expected_price
       CREATE (owner)-[:OWNS]->(i)
       FOREACH (_ IN CASE WHEN box IS NULL AND NOT s.is_wishlist THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_ITEM]->(i))
       FOREACH (container IN CASE WHEN box IS NULL THEN [] ELSE [box] END | CREATE (i)-[:IN_BOX]->(container))
       FOREACH (container IN CASE WHEN target IS NULL THEN [] ELSE [target] END | CREATE (i)-[:WISHLIST_FOR]->(container))
       FOREACH (photo IN s.photos |
         CREATE (i)-[:HAS_PHOTO]->(p:Photo {
           id: randomUUID(),
           url: photo.url,
           is_thumbnail: photo.is_thumbnail,
           uploaded_at: datetime()
         })
         SET p.storage_path = photo.storage_path, p.asset_id = photo.asset_id)
       FOREACH (point IN s.values |
         CREATE (i)-[:HAS_VALUE]->(:ValuePoint {
           id: randomUUID(),
           value: point.value,
           recorded_at: CASE WHEN point.recorded_at IS NULL THEN datetime() ELSE datetime(point.recorded_at) END
         }))
       WITH owner, s, i
       CALL (owner, s, i) {
         UNWIND s.tag_ids AS tagId
         MATCH (owner)-[:OWNS]->(t:Tag {id: tagId})
         WHERE t.user_id = $userId
         CREATE (i)-[:TAGGED]->(t)
         RETURN count(t) AS tagged
       }
       RETURN collect({idx: s.idx, id: i.id}) AS created, sum(tagged) AS tagLinks
     }
     FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, ownedCount, created, tagLinks,
       COUNT { MATCH (owner)-[:OWNS]->(t:Tag) WHERE t.user_id = $userId AND t.id IN $allTagIds } AS validatedTags`,
    { userId, specs, boxIds, allTagIds, newCollection, cap }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const row = rows[0]
  const status = row.status as string
  if (status === "cap") throw new GraphDomainError(`item_limit_reached:${String(row.ownedCount)}:${String(cap)}`)
  if (status === "invalid collection target" || status === "invalid wishlist target") {
    throw new PostgresLikeError("23514", status)
  }
  if (status === "wishlist_target_requires_wishlist") {
    throw new PostgresLikeError(
      "23514",
      'new row for relation "items" violates check constraint "items_wishlist_target_requires_wishlist"'
    )
  }
  const created = (row.created as { idx: number; id: string }[]).slice().sort((a, b) => a.idx - b.idx)
  if (created.length !== specs.length) {
    throw new Error(`Failed to create all items: expected ${specs.length}, got ${created.length}`)
  }
  let photos = 0
  let valuePoints = 0
  specs.forEach((spec) => {
    photos += spec.photos.length
    valuePoints += spec.values.length
  })
  return {
    itemIds: created.map((entry) => entry.id),
    validatedTags: Number(row.validatedTags ?? 0),
    photos,
    valuePoints,
    tagLinks: Number(row.tagLinks ?? 0),
  }
}

/** `getItemCount` in neo4j mode: the user's collection (non-wishlist) items. */
export async function countGraphCollectionItems(userId: string): Promise<number> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     WHERE i.user_id = $userId AND NOT coalesce(i.is_wishlist, false)
     RETURN count(i) AS count`,
    { userId }
  )
  return Number(rows[0]?.count ?? 0)
}

/** Every item's name, kind and container, for the import / suggestion previews. */
export async function listGraphItemMatches(userId: string): Promise<ExistingItemMatchRow[]> {
  const rows = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     WHERE i.user_id = $userId
     OPTIONAL MATCH (i)-[:IN_BOX]->(box:Box)
     OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box)
     RETURN i.name AS name, coalesce(i.is_wishlist, false) AS is_wishlist,
       box.id AS box_id, target.id AS wishlist_target_box_id`,
    { userId }
  )
  return rows.map((row) => ({
    name: (row.name as string | null) ?? null,
    is_wishlist: row.is_wishlist === true,
    box_id: (row.box_id as string | null) ?? null,
    wishlist_target_box_id: (row.wishlist_target_box_id as string | null) ?? null,
  }))
}

/**
 * Roll back the box a failed staged-suggestion apply created. Only an empty
 * box is removed (no child boxes, no items, no wishlist items aimed at it):
 * the item batch is atomic in neo4j mode, so the box is empty unless another
 * request used it in the meantime, and then it is kept rather than taking
 * that request's content with it. Returns whether the box was deleted.
 */
export async function deleteGraphCreatedBox(userId: string, boxId: string): Promise<boolean> {
  if (!isUuid(boxId)) return false
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(b:Box {id: $boxId})
     WHERE b.user_id = $userId
       AND NOT EXISTS { MATCH (b)<-[:CHILD_OF|IN_BOX|WISHLIST_FOR]-() }
     WITH owner, b, b IS NOT NULL AS deleted
     FOREACH (box IN CASE WHEN deleted THEN [b] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1
       DETACH DELETE box)
     RETURN deleted`,
    { userId, boxId: boxId.toLowerCase() }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  return rows[0].deleted === true
}
