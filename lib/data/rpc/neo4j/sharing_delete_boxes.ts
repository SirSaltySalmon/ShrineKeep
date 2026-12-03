import { audienceRankCypher as rank } from "@/lib/graph/audience"
import { LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"

/**
 * Neo4j port of `public.sharing_delete_boxes(p_actor_id, p_box_ids, p_mode)`
 * (final definition: `20260908160000_sharing_box_move_up.sql`, with the item
 * guard from `20260908170000_drop_wishlist_item_private.sql`).
 *
 * - `delete-all`: the selected boxes and their whole subtrees go, with the
 *   items in them (photos, value points, tag links). Wishlist items that
 *   targeted a deleted box survive detached, keeping that box's
 *   `wishlist_visibility` in `wishlist_detached_visibility`
 *   (`sharing_boxes_preserve_wishlist`). Returns the photo manifest for storage
 *   cleanup.
 * - `move-up`: each selected box's surviving children, items and wishlist
 *   targets move to its nearest surviving ancestor, or to the collection root
 *   (`sharing_private.move_up_destinations`). Reparented boxes are clamped to
 *   their new container's audience as `guard_box_tree` does; a wishlist target
 *   that lands on a wider container is accepted (the `allow_move_up_retarget`
 *   path), and one that lands on the root is detached with the deleted box's
 *   audience saved.
 *
 * Each mode is one auto-committed statement (one round trip): it takes the
 * account lock first, resolves the selection, does the work only when every id
 * is the actor's and no hierarchy is cyclic, and bumps the revision once.
 */

const MAX_BOX_IDS = 200
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What PostgREST reports when an argument does not cast to `uuid` / `uuid[]` (before the function body runs). */
class InvalidInputSyntaxError extends Error {
  readonly code = "22P02"
  constructor(type: string, value: unknown) {
    super(`invalid input syntax for type ${type}: "${String(value)}"`)
    this.name = "InvalidInputSyntaxError"
  }
}

function uuidArg(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new InvalidInputSyntaxError("uuid", value)
  return value.toLowerCase()
}

/** `least()` over the `sharing_audience` enum. */
const narrower = (a: string, b: string) =>
  `CASE WHEN ${rank(a)} <= ${rank(b)} THEN coalesce(${a}, 'private') ELSE coalesce(${b}, 'private') END`

/**
 * Shared head of both statements: lock, then resolve the selection. `found`
 * holds the selected boxes the actor owns; `proceed` is false when one is
 * missing (not_found) or sits on a `CHILD_OF` cycle (invalid_input, as the
 * SQL's `CYCLE` check). Every write below runs over lists that are empty
 * unless `proceed`. With one parent per box, a cycle reachable below a box
 * passes through that box, so checking the selected boxes is enough.
 */
const RESOLVE = `
${LOCK_OWNER}
WITH owner, COLLECT {
  MATCH (owner)-[:OWNS]->(b:Box)
  WHERE b.id IN $ids
  RETURN {
    box: b,
    cyclic: EXISTS { MATCH (b)-[:CHILD_OF]->+(b) },
    dest: CASE WHEN $moveUp THEN COLLECT {
      MATCH p = (b)-[:CHILD_OF]->+(a:Box {user_id: $userId})
      WHERE NOT a.id IN $ids
      RETURN a ORDER BY length(p) LIMIT 1
    }[0] END
  } AS entry
} AS found
WITH owner, found,
  size(found) = size($ids) AS complete,
  any(entry IN found WHERE entry.cyclic) AS cyclic
WITH owner, found, complete, cyclic, complete AND NOT cyclic AS proceed`

const BUMP_AND_RETURN = `
SET owner.sharing_revision = CASE WHEN proceed THEN coalesce(owner.sharing_revision, 0) + 1 ELSE owner.sharing_revision END
RETURN complete, cyclic, toString(owner.sharing_revision) AS revision`

const DELETE_ALL = `${RESOLVE}
WITH owner, complete, cyclic, proceed, COLLECT {
  UNWIND CASE WHEN proceed THEN found ELSE [] END AS entry
  WITH entry.box AS sel
  MATCH (sel)<-[:CHILD_OF]-*(d:Box {user_id: $userId})
  RETURN DISTINCT d
} AS doomed
CALL (owner, doomed) {
  UNWIND doomed AS d
  MATCH (owner)-[:OWNS]->(w:Item)-[target:WISHLIST_FOR]->(d)
  SET w.wishlist_detached_visibility = coalesce(d.wishlist_visibility, 'private'), w.updated_at = datetime()
  DELETE target
}
WITH owner, complete, cyclic, proceed, doomed, COLLECT {
  UNWIND doomed AS d
  MATCH (owner)-[:OWNS]->(i:Item)-[:IN_BOX]->(d)
  RETURN DISTINCT i
} AS items
WITH owner, complete, cyclic, proceed, doomed, items, COLLECT {
  UNWIND items AS i
  MATCH (i)-[:HAS_PHOTO]->(p:Photo)
  RETURN {id: p.id, storage_path: p.storage_path, asset_id: p.asset_id} AS photo
} AS photos
CALL (items) {
  UNWIND items AS i
  MATCH (i)-[:HAS_PHOTO|HAS_VALUE]->(x)
  DETACH DELETE x
}
CALL (items) {
  UNWIND items AS i
  DETACH DELETE i
}
CALL (doomed) {
  UNWIND doomed AS d
  DETACH DELETE d
}
WITH owner, complete, cyclic, proceed, photos
${BUMP_AND_RETURN}, photos`

const MOVE_UP = `${RESOLVE}
WITH owner, complete, cyclic, proceed,
  CASE WHEN proceed THEN [entry IN found | {gone: entry.box, dest: entry.dest}] ELSE [] END AS moves
// 1. Surviving children of each deleted box go to its destination, clamped to
//    the new container's audience; a narrowed child clamps its own subtree.
CALL (owner, moves) {
  UNWIND moves AS move
  WITH owner, move.gone AS gone, move.dest AS dest
  MATCH (child:Box {user_id: $userId})-[link:CHILD_OF]->(gone)
  WHERE NOT child.id IN $ids
  DELETE link
  WITH owner, dest, child,
    CASE WHEN dest IS NULL THEN owner.root_collection_visibility ELSE dest.collection_visibility END AS collectionCeiling,
    CASE WHEN dest IS NULL THEN owner.root_wishlist_visibility ELSE dest.wishlist_visibility END AS wishlistCeiling
  FOREACH (_ IN CASE WHEN dest IS NULL THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_BOX]->(child))
  FOREACH (_ IN CASE WHEN dest IS NULL THEN [] ELSE [1] END | CREATE (child)-[:CHILD_OF]->(dest))
  WITH child, child.collection_visibility AS oldCollection, child.wishlist_visibility AS oldWishlist,
    ${narrower("child.collection_visibility", "collectionCeiling")} AS newCollection,
    ${narrower("child.wishlist_visibility", "wishlistCeiling")} AS newWishlist
  SET child.collection_visibility = newCollection,
      child.wishlist_visibility = newWishlist,
      child.updated_at = datetime()
  WITH child, newCollection, newWishlist, oldCollection, oldWishlist
  WHERE ${rank("newCollection")} < ${rank("oldCollection")} OR ${rank("newWishlist")} < ${rank("oldWishlist")}
  MATCH (child)<-[:CHILD_OF]-+(d:Box {user_id: $userId})
  WHERE ${rank("d.collection_visibility")} > ${rank("newCollection")} OR ${rank("d.wishlist_visibility")} > ${rank("newWishlist")}
  SET d.collection_visibility = ${narrower("d.collection_visibility", "newCollection")},
      d.wishlist_visibility = ${narrower("d.wishlist_visibility", "newWishlist")},
      d.updated_at = datetime()
}
// 2. Items in each deleted box go to its destination (or the root).
CALL (owner, moves) {
  UNWIND moves AS move
  WITH owner, move.gone AS gone, move.dest AS dest
  MATCH (owner)-[:OWNS]->(i:Item)-[placed:IN_BOX]->(gone)
  DELETE placed
  FOREACH (_ IN CASE WHEN dest IS NULL AND NOT coalesce(i.is_wishlist, false) THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_ITEM]->(i))
  FOREACH (_ IN CASE WHEN dest IS NULL THEN [] ELSE [1] END | CREATE (i)-[:IN_BOX]->(dest))
  SET i.updated_at = datetime()
}
// 3. Wishlist targets follow; a target that lands on the root detaches with the deleted box's audience.
CALL (owner, moves) {
  UNWIND moves AS move
  WITH owner, move.gone AS gone, move.dest AS dest
  MATCH (owner)-[:OWNS]->(w:Item)-[target:WISHLIST_FOR]->(gone)
  DELETE target
  FOREACH (_ IN CASE WHEN dest IS NULL THEN [] ELSE [1] END | CREATE (w)-[:WISHLIST_FOR]->(dest))
  SET w.wishlist_detached_visibility = CASE WHEN dest IS NULL THEN coalesce(gone.wishlist_visibility, 'private') ELSE null END,
      w.updated_at = datetime()
}
// 4. The selected boxes go.
CALL (moves) {
  UNWIND moves AS move
  WITH move.gone AS gone
  DETACH DELETE gone
}
WITH owner, complete, cyclic, proceed
${BUMP_AND_RETURN}`

type Photo = { id: unknown; storage_path?: unknown; asset_id?: unknown }

const handler: GraphRpcHandler = async (args) => {
  const actor = args.p_actor_id
  const mode = args.p_mode
  const boxIds = args.p_box_ids
  // PostgREST casts every argument before the function body runs.
  const userId = actor === null || actor === undefined ? null : uuidArg(actor)
  if (boxIds !== null && boxIds !== undefined && !Array.isArray(boxIds))
    throw new InvalidInputSyntaxError("uuid[]", boxIds)
  const castIds = Array.isArray(boxIds)
    ? boxIds.map((id) => (id === null || id === undefined ? null : uuidArg(id)))
    : null

  if (userId === null) return fail("authentication_required", 401)
  if (typeof mode !== "string" || (mode !== "delete-all" && mode !== "move-up") || castIds === null) {
    return fail("invalid_input", 400)
  }
  if (castIds.some((id) => id === null)) return fail("invalid_input", 400)
  const ids = Array.from(new Set(castIds as string[]))
  if (ids.length === 0 || ids.length > MAX_BOX_IDS) return fail("invalid_input", 400)
  const moveUp = mode === "move-up"

  const [result] = await writeRows(moveUp ? MOVE_UP : DELETE_ALL, { userId, ids, moveUp })
  // No row: the actor has no User node, so none of the ids can be theirs.
  if (!result || result.complete !== true) return fail("not_found", 404)
  if (result.cyclic === true) return fail("invalid_input", 400)

  const photos = ((result.photos as Photo[] | undefined) ?? []).map((photo) => ({
    id: photo.id,
    storage_path: photo.storage_path ?? null,
    asset_id: photo.asset_id ?? null,
  }))
  return ok({ deletedCount: ids.length, revision: String(result.revision), photos })
}

export default handler
