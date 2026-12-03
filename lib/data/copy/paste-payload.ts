import { GraphDomainError } from "@/lib/graph/tx"
import { PgLikeError, castUuid, notNullViolation } from "./pg-errors"

/**
 * Parse the JSON arguments of `paste_box_trees_atomic` the way the SQL
 * function does (final definition in
 * supabase/migrations/20261119100100_item_cap_definition_and_lock_order.sql):
 * the same casts, the same defaults and the same checks, raising the same
 * messages in the same order. Nothing here reads the database.
 *
 * The SQL raises some errors only while it inserts items, after the box
 * inserts and the cap check (a malformed tag id, a photo without a url, a
 * value point without a value). Those are returned as `lateError` so the
 * graph write can report them after its own checks, in the SQL's order.
 */

export interface PasteBoxSpec {
  /** Index into `boxes`: the graph write links boxes by index. */
  idx: number
  name: string
  description: string | null
  position: number
  /** Index of the parent box in `boxes`, or null for a root (placed under the target). */
  parent_idx: number | null
}

export interface PastePhotoSpec {
  url: string
  is_thumbnail: boolean
  storage_path?: string
  /**
   * Never read from the payload. Set on the server by `resolvePasteAssets`
   * (`paste_box_trees_atomic` handler) from the owner's ready item-photo asset
   * at `storage_path`, so a pasted photo is still collected and signed.
   */
  asset_id?: string
}

export interface PasteValueSpec {
  value: number
  /** ISO 8601 text for Cypher's `datetime()`, or null for "now" (the column default). */
  recorded_at: string | null
}

export interface PasteItemSpec {
  box_idx: number
  is_wishlist: boolean
  name: string
  description: string | null
  position: number
  current_value: number | null
  acquisition_date: string | null
  acquisition_price: number | null
  expected_price: number | null
  thumbnail_url: string | null
  photos: PastePhotoSpec[]
  tag_ids: string[]
  history: PasteValueSpec[]
}

export interface PastePlan {
  boxes: PasteBoxSpec[]
  /** Collection items then wishlist items, each in the SQL's insert order. */
  items: PasteItemSpec[]
  /** Box indexes of the root nodes in `created_box_ids` order. */
  rootOrder: number[]
  /** Some nodes never connect to a root (a parent cycle): `failed to resolve full box tree`. */
  unresolved: boolean
  collectionItemCount: number
  createdItems: number
  /** Every tag id named by any item, for one lookup. */
  tagIds: string[]
  lateError: Error | null
}

type Json = unknown

/** `value->>'key'`: the field as text, or null. */
function fieldText(value: Json, key: string): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  return jsonText((value as Record<string, Json>)[key])
}

function jsonText(field: Json): string | null {
  if (field === null || field === undefined) return null
  if (typeof field === "string") return field
  if (typeof field === "number" || typeof field === "boolean") return String(field)
  return JSON.stringify(field)
}

/** `value ? 'key'` with `value->'key'`: whether the key is present, and its JSON. */
function field(value: Json, key: string): { present: boolean; value: Json } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { present: false, value: null }
  const record = value as Record<string, Json>
  // supabase-js serialises with JSON.stringify, which drops undefined members.
  const present = Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined
  return { present, value: present ? record[key] : null }
}

/** `jsonb_array_elements(coalesce(p, '[]'))`. */
function elements(value: Json): Json[] {
  if (value === null || value === undefined) return []
  if (Array.isArray(value)) return value
  if (typeof value === "object") throw new PgLikeError("cannot extract elements from an object", "22023")
  throw new PgLikeError("cannot extract elements from a scalar", "22023")
}

function nullIfEmpty(text: string | null): string | null {
  return text === "" ? null : text
}

function castInteger(text: string | null): number | null {
  if (text === null) return null
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw new PgLikeError(`invalid input syntax for type integer: "${text}"`, "22P02")
  const value = parseInt(text, 10)
  if (value > 2147483647 || value < -2147483648) {
    throw new PgLikeError(`value "${text}" is out of range for type integer`, "22003")
  }
  return value
}

function castNumeric(text: string | null): number | null {
  if (text === null) return null
  if (!/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(text)) {
    throw new PgLikeError(`invalid input syntax for type numeric: "${text}"`, "22P02")
  }
  return Number(text)
}

/** Postgres' special date inputs that name a finite date, in PostgREST's UTC session zone. */
const RELATIVE_DAYS: Record<string, number> = { yesterday: -1, today: 0, now: 0, tomorrow: 1 }

/** `YYYY-MM-DD`, then optionally a time and a zone; the parts Postgres reads from an ISO date or timestamp. */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i

type DateTimeParts = { date: string; time: string | null; zone: string }

/**
 * Split an ISO date or timestamp, or throw Postgres' errors: 22007 when it is
 * not one, 22008 when a field is out of range (the 31st of February, hour 25).
 */
function dateTimeParts(text: string, type: string): DateTimeParts {
  const match = DATE_TIME.exec(text.trim())
  if (!match) throw new PgLikeError(`invalid input syntax for type ${type}: "${text}"`, "22007")
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(year, month - 1, day))
  const dayValid = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  const timeValid =
    match[4] === undefined ||
    (Number(match[4]) < 24 && Number(match[5]) < 60 && (match[6] === undefined || Number(match[6]) < 60))
  if (!dayValid || !timeValid) {
    throw new PgLikeError(`date/time field value out of range: "${text}"`, "22008")
  }
  const zone = match[8] === undefined || match[8].toUpperCase() === "Z" ? "Z" : match[8]
  const time = match[4] === undefined ? null : `${match[4]}:${match[5]}:${match[6] ?? "00"}${match[7] ?? ""}`
  return { date: `${match[1]}-${match[2]}-${match[3]}`, time, zone }
}

function castDate(text: string | null): string | null {
  if (text === null) return null
  const word = text.trim().toLowerCase()
  if (word === "epoch") return "1970-01-01"
  if (Object.prototype.hasOwnProperty.call(RELATIVE_DAYS, word)) {
    return new Date(Date.now() + RELATIVE_DAYS[word] * 86_400_000).toISOString().slice(0, 10)
  }
  // A time after the date is accepted and dropped, as `'2025-04-12 10:00'::date` does.
  return dateTimeParts(text, "date").date
}

/** A `timestamptz` input as text Cypher's `datetime()` accepts (no zone means UTC, PostgREST's session zone). */
function castTimestamp(text: string): string {
  const parts = dateTimeParts(text, "timestamp with time zone")
  return `${parts.date}T${parts.time ?? "00:00:00"}${parts.zone}`
}

function castBoolean(field: Json): boolean | null {
  if (field === null || field === undefined) return null
  if (typeof field === "boolean") return field
  const text = jsonText(field)!.trim().toLowerCase()
  if (["t", "true", "y", "yes", "on", "1"].indexOf(text) >= 0) return true
  if (["f", "false", "n", "no", "off", "0"].indexOf(text) >= 0) return false
  throw new PgLikeError(`invalid input syntax for type boolean: "${jsonText(field)}"`, "22P02")
}

/** `btrim(name) = ''`: btrim with no characters strips spaces only. */
function blank(name: string): boolean {
  return name.replace(/^ +| +$/g, "") === ""
}

interface ParsedItem {
  box_temp_id: string
  position: number
  name: string
  description: string | null
  current_value: number | null
  acquisition_date: string | null
  acquisition_price: number | null
  expected_price: number | null
  thumbnail_url: string | null
  photos: Json
  tag_ids: Json
  value_history: { present: boolean; value: Json }
}

function parseItems(raw: Json, wishlist: boolean): ParsedItem[] {
  const relation = wishlist ? "tmp_wishlist_items" : "tmp_items"
  return elements(raw).map((element) => {
    const boxTempText = fieldText(element, "box_temp_id")
    const boxTemp = boxTempText === null ? null : castUuid(boxTempText)
    const position = castInteger(fieldText(element, "position")) ?? 0
    const name = fieldText(element, "name") ?? ""
    const description = nullIfEmpty(fieldText(element, "description"))
    const currentValue = castNumeric(fieldText(element, "current_value"))
    const acquisitionDate = wishlist ? null : castDate(nullIfEmpty(fieldText(element, "acquisition_date")))
    const acquisitionPrice = wishlist ? null : castNumeric(fieldText(element, "acquisition_price"))
    const expectedPrice = wishlist ? castNumeric(fieldText(element, "expected_price")) : null
    const thumbnailUrl = nullIfEmpty(fieldText(element, "thumbnail_url"))
    const photos = field(element, "photos")
    const tagIds = field(element, "tag_ids")
    if (boxTemp === null) throw notNullViolation("box_temp_id", relation)
    return {
      box_temp_id: boxTemp,
      position,
      name,
      description,
      current_value: currentValue,
      acquisition_date: acquisitionDate,
      acquisition_price: acquisitionPrice,
      expected_price: expectedPrice,
      thumbnail_url: thumbnailUrl,
      // coalesce(i->'photos', '[]'): a JSON null stays a JSON null and is skipped later.
      photos: photos.present ? photos.value : [],
      tag_ids: tagIds.present ? tagIds.value : [],
      value_history: field(element, "value_history"),
    }
  })
}

/** Photos, tags and value points of one item, in the order the SQL inserts them. Throws what the inserts would raise. */
function itemChildren(item: ParsedItem): Pick<PasteItemSpec, "photos" | "tag_ids" | "history"> {
  const photos: PastePhotoSpec[] = []
  if (Array.isArray(item.photos)) {
    for (const element of item.photos) {
      const url = fieldText(element, "url")
      const storagePath = fieldText(element, "storage_path")
      const isThumbnail = castBoolean(field(element, "is_thumbnail").value)
      if (url === null) throw notNullViolation("url", "photos")
      if (isThumbnail === null) throw notNullViolation("is_thumbnail", "photos")
      // asset_id is never taken from the payload (the SQL inserts url, storage_path and is_thumbnail
      // only); the graph handler resolves it on the server from the owner's registered assets.
      const photo: PastePhotoSpec = { url, is_thumbnail: isThumbnail }
      if (storagePath !== null) photo.storage_path = storagePath
      photos.push(photo)
    }
  }

  const tagIds: string[] = []
  if (Array.isArray(item.tag_ids)) {
    for (const element of item.tag_ids) {
      const text = jsonText(element)
      if (text === null) continue
      const id = castUuid(text)
      // ON CONFLICT DO NOTHING
      if (tagIds.indexOf(id) < 0) tagIds.push(id)
    }
  }

  const history: PasteValueSpec[] = []
  const raw = item.value_history
  if (raw.present && Array.isArray(raw.value) && raw.value.length > 0) {
    for (const element of raw.value) {
      const value = castNumeric(fieldText(element, "value"))
      const recordedText = fieldText(element, "recorded_at")
      const recordedAt = recordedText === null ? null : castTimestamp(recordedText)
      if (value === null) throw notNullViolation("value", "value_history")
      if (recordedAt === null) throw notNullViolation("recorded_at", "value_history")
      history.push({ value, recorded_at: recordedAt })
    }
  } else if (!raw.present && item.current_value !== null) {
    history.push({ value: item.current_value, recorded_at: null })
  }
  return { photos, tag_ids: tagIds, history }
}

/** Stable sort by position, the `ORDER BY position` the SQL loops use. */
function byPosition<T extends { position: number }>(list: T[]): T[] {
  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.position - b.entry.position || a.index - b.index)
    .map((pair) => pair.entry)
}

export function parsePastePayload(args: Record<string, unknown>): PastePlan {
  // tmp_nodes
  const nodes: {
    temp_id: string
    parent_temp_id: string | null
    name: string
    description: string | null
    position: number
  }[] = []
  const seen: Record<string, true> = {}
  for (const element of elements(args.p_nodes)) {
    const tempText = fieldText(element, "temp_id")
    const tempId = tempText === null ? null : castUuid(tempText)
    const parentText = nullIfEmpty(fieldText(element, "parent_temp_id"))
    const parentTempId = parentText === null ? null : castUuid(parentText)
    const name = fieldText(element, "name") ?? ""
    const description = nullIfEmpty(fieldText(element, "description"))
    const position = castInteger(fieldText(element, "position")) ?? 0
    if (tempId === null) throw notNullViolation("temp_id", "tmp_nodes")
    if (seen[tempId]) {
      throw new PgLikeError('duplicate key value violates unique constraint "tmp_nodes_pkey"', "23505")
    }
    seen[tempId] = true
    nodes.push({ temp_id: tempId, parent_temp_id: parentTempId, name, description, position })
  }

  if (nodes.length === 0) throw new GraphDomainError("nodes payload is required")
  if (nodes.some((node) => blank(node.name))) throw new GraphDomainError("all boxes must have non-empty names")
  if (nodes.some((node) => node.parent_temp_id !== null && !seen[node.parent_temp_id])) {
    throw new GraphDomainError("invalid parent_temp_id in nodes payload")
  }

  const items = parseItems(args.p_items, false)
  const wishlistItems = parseItems(args.p_wishlist_items, true)
  if (items.some((item) => blank(item.name)) || wishlistItems.some((item) => blank(item.name))) {
    throw new GraphDomainError("all items must have non-empty names")
  }
  if (items.concat(wishlistItems).some((item) => !seen[item.box_temp_id])) {
    throw new GraphDomainError("invalid box_temp_id in items payload")
  }

  const indexOf: Record<string, number> = {}
  nodes.forEach((node, index) => {
    indexOf[node.temp_id] = index
  })
  const boxes: PasteBoxSpec[] = nodes.map((node, index) => ({
    idx: index,
    name: node.name,
    description: node.description,
    position: node.position,
    parent_idx: node.parent_temp_id === null ? null : indexOf[node.parent_temp_id],
  }))

  // The SQL inserts roots, then children of inserted boxes, until a round inserts nothing.
  const resolved: boolean[] = boxes.map((box) => box.parent_idx === null)
  for (let changed = true; changed;) {
    changed = false
    boxes.forEach((box) => {
      if (!resolved[box.idx] && box.parent_idx !== null && resolved[box.parent_idx]) {
        resolved[box.idx] = true
        changed = true
      }
    })
  }

  const rootOrder = byPosition(boxes.filter((box) => box.parent_idx === null)).map((box) => box.idx)

  let lateError: Error | null = null
  const specs: PasteItemSpec[] = []
  const plan = (list: ParsedItem[], wishlist: boolean) => {
    byPosition(list).forEach((item) => {
      let children: Pick<PasteItemSpec, "photos" | "tag_ids" | "history"> = { photos: [], tag_ids: [], history: [] }
      if (lateError === null) {
        try {
          children = itemChildren(item)
        } catch (error) {
          lateError = error as Error
        }
      }
      specs.push({
        box_idx: indexOf[item.box_temp_id],
        is_wishlist: wishlist,
        name: item.name,
        description: item.description,
        position: item.position,
        current_value: item.current_value,
        acquisition_date: item.acquisition_date,
        acquisition_price: item.acquisition_price,
        expected_price: item.expected_price,
        thumbnail_url: item.thumbnail_url,
        ...children,
      })
    })
  }
  plan(items, false)
  plan(wishlistItems, true)

  const tagIds: string[] = []
  specs.forEach((spec) =>
    spec.tag_ids.forEach((id) => {
      if (tagIds.indexOf(id) < 0) tagIds.push(id)
    })
  )

  return {
    boxes,
    items: specs,
    rootOrder,
    unresolved: resolved.some((done) => !done),
    collectionItemCount: items.length,
    createdItems: items.length + wishlistItems.length,
    tagIds,
    lateError,
  }
}
