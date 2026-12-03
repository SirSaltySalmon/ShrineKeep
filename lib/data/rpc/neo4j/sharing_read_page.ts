import { epochPair, pgDate, pgTimestampFromPair } from "@/lib/graph/mappers"
import { compareEpochPairs, compareIds, compareNullsLast } from "@/lib/graph/rows"
import { readRows, type GraphRow } from "@/lib/graph/tx"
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
 * Neo4j port of `public.sharing_read_page(p_owner_id, p_viewer_id, p_surface,
 * p_parent_id, p_after_key, p_expected_revision)` (final definition:
 * `20260908150000_audience_ceiling.sql`).
 *
 * Surfaces, 21 rows per page (the read core shows 20 and uses the 21st to
 * detect more):
 * - `boxes`: visible direct children of a visible parent box, or visible root
 *   boxes, by `coalesce(position, 0), id`, each with `hasVisibleChildren`;
 * - `items`: owned items at the root (gated by the root collection audience,
 *   financials shown when `root_share_financials`) or in one visible box
 *   (financials shown when that box has `share_financials`), same order;
 * - `wishlist`: wishlist items whose audience (the target box's
 *   `wishlist_visibility`, or `coalesce(wishlist_detached_visibility,
 *   root_wishlist_visibility)` without a target) admits the viewer, optionally
 *   only those targeting `p_parent_id`, by `created_at DESC, id DESC`.
 *
 * One read statement: the context gate, the parent check and the page.
 * Hidden things answer `not_found`, exactly like things that do not exist.
 */

type Surface = "boxes" | "items" | "wishlist"
const SURFACES: readonly string[] = ["boxes", "items", "wishlist"]
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

const HEAD = `${contextCypher("OPTIONAL MATCH (owner:User {id: $ownerId})")}
OPTIONAL MATCH (parent:Box {id: $parentId, user_id: $ownerId})
WITH owner, category, ok, parent,
  CASE WHEN NOT ok THEN false
    WHEN $parentId IS NULL THEN true
    ELSE parent IS NOT NULL AND ${visibleTo("parent.collection_visibility")} END AS parentOk,
  ok AND ${visibleTo("owner.root_collection_visibility")} AS rootOk`

const POSITION_KEYSET = (node: string) =>
  `($afterId IS NULL OR coalesce(${node}.position, 0) > $afterValue
    OR (coalesce(${node}.position, 0) = $afterValue AND ${node}.id > $afterId))`

function boxesBody(hasParent: boolean): string {
  const match = hasParent
    ? "MATCH (b:Box {user_id: $ownerId})-[:CHILD_OF]->(parent)"
    : "MATCH (owner)-[:ROOT_BOX]->(b:Box {user_id: $ownerId})"
  return `
  ${match}
  WHERE ${visibleTo("b.collection_visibility")} AND ${POSITION_KEYSET("b")}
  WITH b, parent, category ORDER BY coalesce(b.position, 0), b.id LIMIT ${PAGE_LIMIT}
  RETURN 'row' AS kind, {
    id: b.id, name: b.name, description: b.description,
    position: coalesce(b.position, 0), displayParentId: parent.id,
    hasVisibleChildren: EXISTS {
      MATCH (child:Box {user_id: $ownerId})-[:CHILD_OF]->(b)
      WHERE ${visibleTo("child.collection_visibility")}
    }
  } AS entry`
}

function itemsBody(hasParent: boolean): string {
  const match = hasParent
    ? "MATCH (i:Item {user_id: $ownerId})-[:IN_BOX]->(parent)"
    : "MATCH (owner)-[:ROOT_ITEM]->(i:Item {user_id: $ownerId})"
  const share = hasParent ? "coalesce(parent.share_financials, false)" : "coalesce(owner.root_share_financials, false)"
  return `
  ${match}
  WHERE NOT coalesce(i.is_wishlist, false) AND ${POSITION_KEYSET("i")}
  WITH i, ${share} AS share ORDER BY coalesce(i.position, 0), i.id LIMIT ${PAGE_LIMIT}
  RETURN 'row' AS kind, {
    id: i.id, name: i.name, description: i.description,
    position: coalesce(i.position, 0), thumbnailReferenceId: ${THUMBNAIL_REFERENCE},
    currentValue: CASE WHEN share THEN i.current_value END,
    acquisitionPrice: CASE WHEN share THEN i.acquisition_price END,
    acquisitionDate: CASE WHEN share THEN toString(i.acquisition_date) END
  } AS entry`
}

const WISHLIST_BODY = `
  MATCH (i:Item {user_id: $ownerId, is_wishlist: true})
  OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box {user_id: $ownerId})
  WITH owner, category, i, target
  WHERE ${visibleTo(
    "CASE WHEN target IS NOT NULL THEN target.wishlist_visibility ELSE coalesce(i.wishlist_detached_visibility, owner.root_wishlist_visibility) END"
  )}
    AND ($parentId IS NULL OR target.id = $parentId)
    AND ($afterId IS NULL OR i.created_at < datetime($afterValue)
      OR (i.created_at = datetime($afterValue) AND i.id < $afterId))
  WITH category, i, target ORDER BY i.created_at DESC, i.id DESC LIMIT ${PAGE_LIMIT}
  RETURN 'row' AS kind, {
    id: i.id, name: i.name, description: i.description, createdAt: ${epochPair("i.created_at")},
    thumbnailReferenceId: ${THUMBNAIL_REFERENCE},
    expectedPrice: i.expected_price,
    visibleTarget: CASE WHEN target IS NOT NULL AND ${visibleTo("target.collection_visibility")}
      THEN {id: target.id, name: target.name} END
  } AS entry`

function statement(surface: Surface, hasParent: boolean): string {
  const body = surface === "boxes" ? boxesBody(hasParent) : surface === "items" ? itemsBody(hasParent) : WISHLIST_BODY
  const gate = surface === "items" && !hasParent ? "rootOk" : "true"
  return `${HEAD}
CALL (owner, category, ok, parent, parentOk, rootOk) {
  RETURN 'head' AS kind, null AS entry
  UNION ALL
  WITH owner, category, parent
  WHERE $run AND ok AND parentOk AND ${gate}
  ${body}
}
RETURN ok, category, toString(owner.sharing_revision) AS revision, parentOk, rootOk, kind, entry`
}

type AfterKey = { id: string; value: string | number }

/** The SQL's key checks and casts; null when the key would be `invalid_input`. */
function parseAfterKey(key: unknown, surface: Surface): AfterKey | null {
  if (!isJsonObject(key) || !("id" in key) || !("value" in key)) return null
  if (typeof key.id !== "string") return null
  const id = parseUuid(key.id)
  if (id === null) return null
  if (surface === "wishlist") {
    if (typeof key.value !== "string") return null
    const value = parseTimestamptz(key.value)
    return value === null ? null : { id, value }
  }
  if (typeof key.value !== "number" || !Number.isInteger(key.value) || key.value < INT32_MIN || key.value > INT32_MAX)
    return null
  return { id, value: key.value }
}

function projectRow(surface: Surface, entry: Record<string, unknown>): Record<string, unknown> {
  if (surface === "boxes") {
    return {
      key: { value: entry.position, id: entry.id },
      item: {
        id: entry.id,
        name: entry.name,
        description: entry.description ?? null,
        displayParentId: entry.displayParentId ?? null,
        hasVisibleChildren: entry.hasVisibleChildren === true,
      },
    }
  }
  if (surface === "items") {
    return {
      key: { value: entry.position, id: entry.id },
      item: {
        id: entry.id,
        name: entry.name,
        description: entry.description ?? null,
        thumbnail: null,
        thumbnailReferenceId: entry.thumbnailReferenceId ?? null,
        currentValue: entry.currentValue ?? null,
        acquisitionPrice: entry.acquisitionPrice ?? null,
        acquisitionDate: pgDate(entry.acquisitionDate),
      },
    }
  }
  return {
    key: { value: pgTimestampFromPair(entry.createdAt), id: entry.id },
    item: {
      id: entry.id,
      name: entry.name,
      description: entry.description ?? null,
      thumbnail: null,
      thumbnailReferenceId: entry.thumbnailReferenceId ?? null,
      expectedPrice: entry.expectedPrice ?? null,
      visibleTarget: entry.visibleTarget ?? null,
    },
  }
}

/** The page order of the boxes and items surfaces: `coalesce(position, 0), id`. */
function byPosition(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return compareNullsLast(a.position, b.position) || compareIds(a.id, b.id)
}

/** The page order of the wishlist surface: `created_at DESC, id DESC`. */
function newestFirst(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return compareEpochPairs(b.createdAt, a.createdAt) || compareIds(b.id, a.id)
}

const handler: GraphRpcHandler = async (args) => {
  requireArgs("sharing_read_page", args, ["p_owner_id", "p_viewer_id", "p_surface"])
  // PostgREST casts every argument before the function body runs.
  const ownerId = uuidArg(args.p_owner_id)
  const viewerId = uuidArg(args.p_viewer_id)
  const parentId = uuidArg(args.p_parent_id)
  const expectedRevision = bigintArg(args.p_expected_revision)
  const surfaceText = textArg(args.p_surface)
  const rawKey = jsonbArg(args.p_after_key)
  if (ownerId === null) return notFound()

  const surface = surfaceText !== null && SURFACES.indexOf(surfaceText) >= 0 ? (surfaceText as Surface) : null
  const afterKey = surface !== null && rawKey !== null ? parseAfterKey(rawKey, surface) : null
  const keyInvalid = rawKey !== null && afterKey === null
  const run = surface !== null && !keyInvalid

  const rows: GraphRow[] = await readRows(statement(surface ?? "boxes", parentId !== null), {
    ownerId,
    viewerId,
    parentId,
    run,
    afterId: afterKey?.id ?? null,
    afterValue: afterKey?.value ?? null,
  })
  // Every row repeats the gate's answers; the head row is there even when the page is empty.
  const row = rows[0]
  if (!row || row.ok !== true) return notFound()
  const revision = (row.revision as string | null) ?? null
  if (expectedRevision !== null && revision !== null && expectedRevision !== revision) return cursorReset()
  if (surface === null) return invalidInput()
  if (row.parentOk !== true) return notFound()
  if (surface === "items" && parentId === null && row.rootOk !== true) return notFound()
  if (keyInvalid) return invalidInput()

  const entries = rows.filter((entry) => entry.kind === "row").map((entry) => entry.entry as Record<string, unknown>)
  entries.sort(surface === "wishlist" ? newestFirst : byPosition)
  return ok({ rows: entries.map((entry) => projectRow(surface, entry)), revision, viewerCategory: row.category })
}

export default handler
