import { GraphUserMissingError, LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import type { PhotoStorageRow } from "@/lib/api/photo-storage"
import { ITEMS_NOT_OWNED, type DeletedItems } from "./types"

/**
 * Item move and delete for neo4j mode. Each is one auto-committed statement
 * that takes the account lock first, is anchored on the acting user (there is
 * no RLS behind it), changes nothing when a check fails and bumps
 * `sharing_revision` once when it changes something.
 */

/** The shape of the error PostgREST returns when `guard_item_targets` rejects a `box_id` that is not the owner's box. */
export class InvalidCollectionTargetError extends Error {
  readonly code = "23514"
  readonly details = null
  readonly hint = null
  constructor() {
    super("invalid collection target")
    this.name = "InvalidCollectionTargetError"
  }
}

/** Graph ids are stored lower-case and compared exactly; Postgres compares uuids without regard to case. */
const lower = (id: string) => id.toLowerCase()

/**
 * Move items to `targetBoxId` (null: out of every box). Mirrors the Supabase
 * path exactly: it updates `box_id` only, so an owned item swaps `IN_BOX` /
 * `ROOT_ITEM` and a wishlist item swaps `IN_BOX` (a wishlist item outside a
 * box has no `ROOT_ITEM`) while its `WISHLIST_FOR` target and
 * `wishlist_detached_visibility` stay as they are, as `guard_item_targets`
 * leaves them when the target does not change.
 *
 * Checks, in the Supabase order:
 * - a batch (more than one id) must name only the user's items, each once:
 *   `Some items not found or do not belong to user`;
 * - a single id that is not the user's matches nothing (RLS filters it out of
 *   the UPDATE): no error, nothing changes, no revision bump, and the result
 *   still reports one moved item, exactly as the Supabase path does;
 * - the target must be the user's box: `invalid collection target` (23514),
 *   raised only when some item would actually be updated.
 */
export async function moveGraphItems(
  userId: string,
  itemIds: string[],
  targetBoxId: string | null
): Promise<{ movedCount: number }> {
  if (itemIds.length === 0) return { movedCount: 0 }
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (i:Item) WHERE i.id IN $itemIds AND i.user_id = $userId AND (owner)-[:OWNS]->(i)
     WITH owner, collect(DISTINCT i) AS items
     OPTIONAL MATCH (target:Box {id: $targetId}) WHERE target.user_id = $userId AND (owner)-[:OWNS]->(target)
     WITH owner, items, target,
       CASE
         WHEN $checkAll AND size(items) <> size($itemIds) THEN 'not_owned'
         WHEN size(items) = 0 THEN 'none'
         WHEN $targetId IS NOT NULL AND target IS NULL THEN 'invalid_target'
         ELSE 'ok'
       END AS status
     CALL (owner, items, target, status) {
       UNWIND CASE WHEN status = 'ok' THEN items ELSE [] END AS i
       CALL (i) { MATCH (i)-[old:IN_BOX]->(:Box) DELETE old }
       CALL (i) { MATCH (:User)-[old:ROOT_ITEM]->(i) DELETE old }
       FOREACH (_ IN CASE WHEN target IS NULL AND NOT coalesce(i.is_wishlist, false) THEN [1] ELSE [] END |
         CREATE (owner)-[:ROOT_ITEM]->(i))
       FOREACH (box IN CASE WHEN target IS NULL THEN [] ELSE [target] END | CREATE (i)-[:IN_BOX]->(box))
       SET i.updated_at = datetime()
       RETURN count(i) AS moved
     }
     FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, moved`,
    {
      userId,
      // Duplicates kept on purpose: the Supabase path compares distinct matches with this list's length.
      itemIds: itemIds.map(lower),
      targetId: targetBoxId === null ? null : lower(targetBoxId),
      checkAll: itemIds.length > 1,
    }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const status = rows[0].status as string
  if (status === "not_owned") throw new Error(ITEMS_NOT_OWNED)
  if (status === "invalid_target") throw new InvalidCollectionTargetError()
  return { movedCount: itemIds.length }
}

/**
 * Delete items with their photos, value history and tag links in one
 * statement. Every id must be one of the user's items, each named once
 * (`Some items not found or do not belong to user`), or nothing is deleted.
 * Returns the photo rows the items had, for the storage clean-up; this
 * function never touches storage.
 */
export async function deleteGraphItems(userId: string, itemIds: string[]): Promise<DeletedItems> {
  if (itemIds.length === 0) return { deletedCount: 0, photos: [] }
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (i:Item) WHERE i.id IN $itemIds AND i.user_id = $userId AND (owner)-[:OWNS]->(i)
     WITH owner, collect(DISTINCT i) AS items
     WITH owner, items, size(items) = size($itemIds) AS ok
     CALL (items, ok) {
       UNWIND CASE WHEN ok THEN items ELSE [] END AS i
       MATCH (i)-[:HAS_PHOTO]->(p:Photo)
       RETURN collect(p {.id, .storage_path, .asset_id}) AS photos
     }
     CALL (items, ok) {
       UNWIND CASE WHEN ok THEN items ELSE [] END AS i
       CALL (i) { MATCH (i)-[:HAS_PHOTO]->(p:Photo) DETACH DELETE p }
       CALL (i) { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) DETACH DELETE v }
       DETACH DELETE i
       RETURN count(*) AS deleted
     }
     FOREACH (_ IN CASE WHEN ok THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN ok, photos`,
    // Duplicates kept on purpose, as above.
    { userId, itemIds: itemIds.map(lower) }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  if (rows[0].ok !== true) throw new Error(ITEMS_NOT_OWNED)
  const photos = ((rows[0].photos as Record<string, unknown>[] | null) ?? []).map(
    (photo): PhotoStorageRow => ({
      id: photo.id as string,
      storage_path: typeof photo.storage_path === "string" ? photo.storage_path : null,
      asset_id: typeof photo.asset_id === "string" ? photo.asset_id : null,
    })
  )
  return { deletedCount: itemIds.length, photos }
}
