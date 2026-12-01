import type { Box } from "@/lib/types"
import { GraphUserMissingError, LOCK_OWNER, readRows, writeRows } from "@/lib/graph/tx"
import { mapBox } from "@/lib/graph/mappers"
import { audienceRankCypher } from "@/lib/graph/audience"
import type { BoxIdentity, BoxPickerLevel, NewBox } from "./types"

/**
 * Box writes and reads for neo4j mode. Every statement is anchored on the
 * acting user (there is no RLS behind it) and each write is one auto-committed
 * statement that takes the account lock first. The rules re-implemented here
 * are the ones `sharing_private.guard_box_tree` and
 * `sharing_private.clamp_narrowed_subtrees` enforce in Postgres.
 */

/** The shape of the error supabase-js returns for `.single()` on zero rows; `moveBoxes` surfaces it when the target is not the user's. */
export class SingleRowMissingError extends Error {
  readonly code = "PGRST116"
  readonly details = "The result contains 0 rows"
  readonly hint = null
  constructor() {
    super("Cannot coerce the result to a single JSON object")
    this.name = "SingleRowMissingError"
  }
}

/** Raised where `guard_box_tree` raises `publication unavailable` (42501). */
export class PublicationUnavailableError extends Error {
  readonly code = "42501"
  constructor() {
    super("publication unavailable")
    this.name = "PublicationUnavailableError"
  }
}

const rank = audienceRankCypher

/** Graph ids are stored lower-case and compared exactly; Postgres compares uuids without regard to case. */
const lower = (id: string) => id.toLowerCase()

/** `NOT sharing_private.owner_is_publishable(owner)`, for a statement that has the user bound as `owner`. */
const OWNER_CANNOT_PUBLISH = "(coalesce(owner.is_sandbox, false) OR owner.public_access_disabled_at IS NOT NULL)"

/**
 * Create boxes in one statement. Mirrors `createBoxes` in `lib/api/create-box.ts`
 * plus the insert half of `guard_box_tree`: every parent must be the user's,
 * a new box copies its container's audiences (the user's root settings for a
 * top-level box), and the revision is bumped once. Nothing is written when a
 * check fails. Returns the new ids in input order.
 */
export async function createGraphBoxes(userId: string, boxes: NewBox[]): Promise<string[]> {
  if (boxes.length === 0) return []
  const specs = boxes.map((box, index) => ({
    idx: index,
    name: box.name,
    description: box.description,
    parent_box_id: box.parent_box_id === null ? null : lower(box.parent_box_id),
    position: box.position,
  }))
  // Duplicates kept on purpose: the Supabase path compares distinct matches with this list's length.
  const parentIds = specs.map((spec) => spec.parent_box_id).filter((id): id is string => id !== null)
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (p:Box) WHERE p.id IN $parentIds AND p.user_id = $userId AND (owner)-[:OWNS]->(p)
     WITH owner, collect(DISTINCT p) AS parents
     WITH owner, parents,
       CASE
         WHEN size(parents) <> size($parentIds) THEN 'invalid_parent'
         WHEN ${OWNER_CANNOT_PUBLISH}
           AND (any(x IN parents WHERE x.collection_visibility <> 'private' OR x.wishlist_visibility <> 'private')
             OR (any(s IN $specs WHERE s.parent_box_id IS NULL)
               AND (coalesce(owner.root_collection_visibility, 'private') <> 'private'
                 OR coalesce(owner.root_wishlist_visibility, 'private') <> 'private')))
           THEN 'publication_unavailable'
         ELSE 'ok'
       END AS status
     CALL (owner, status) {
       UNWIND CASE WHEN status = 'ok' THEN $specs ELSE [] END AS spec
       OPTIONAL MATCH (owner)-[:OWNS]->(parent:Box {id: spec.parent_box_id})
       CREATE (b:Box {
         id: randomUUID(),
         user_id: owner.id,
         name: spec.name,
         position: toInteger(spec.position),
         collection_visibility: CASE WHEN parent IS NULL THEN coalesce(owner.root_collection_visibility, 'private')
           ELSE coalesce(parent.collection_visibility, 'private') END,
         wishlist_visibility: CASE WHEN parent IS NULL THEN coalesce(owner.root_wishlist_visibility, 'private')
           ELSE coalesce(parent.wishlist_visibility, 'private') END,
         share_financials: CASE WHEN parent IS NULL THEN coalesce(owner.root_share_financials, false)
           ELSE coalesce(parent.share_financials, false) END,
         created_at: datetime(),
         updated_at: datetime()
       })
       SET b.description = spec.description
       CREATE (owner)-[:OWNS]->(b)
       FOREACH (_ IN CASE WHEN parent IS NULL THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_BOX]->(b))
       FOREACH (container IN CASE WHEN parent IS NULL THEN [] ELSE [parent] END | CREATE (b)-[:CHILD_OF]->(container))
       RETURN collect({idx: spec.idx, id: b.id}) AS created
     }
     FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, created`,
    { userId, parentIds, specs }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const status = rows[0].status as string
  if (status === "invalid_parent") throw new Error("Some parent boxes not found or do not belong to user")
  if (status === "publication_unavailable") throw new PublicationUnavailableError()
  const created = (rows[0].created as { idx: number; id: string }[]).slice().sort((a, b) => a.idx - b.idx)
  if (created.length !== boxes.length) {
    throw new Error(`Failed to create all boxes: expected ${boxes.length}, got ${created.length}`)
  }
  return created.map((row) => row.id)
}

/**
 * Move boxes in one statement: the ownership check, the cycle check (one
 * ancestor traversal instead of one query per level) and the reparent.
 * Same checks, order and messages as `moveBoxes` in `lib/api/move-box.ts`.
 *
 * On reparent each moved box is clamped to the narrower of its own audience
 * and its new container's (root settings at the top level), then every wider
 * descendant is clamped to the moved box, as the reparent branch of
 * `guard_box_tree` plus `clamp_narrowed_subtrees` do. The descendant clamp
 * runs after every box is reparented, so it follows the new tree just like the
 * AFTER ROW trigger does after the UPDATE statement.
 */
export async function moveGraphBoxes(
  userId: string,
  boxIds: string[],
  targetParentBoxId: string | null
): Promise<{ movedCount: number }> {
  if (boxIds.length === 0) return { movedCount: 0 }
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (m:Box) WHERE m.id IN $boxIds AND m.user_id = $userId AND (owner)-[:OWNS]->(m)
     WITH owner, collect(DISTINCT m) AS moved
     OPTIONAL MATCH (target:Box {id: $targetId}) WHERE target.user_id = $userId AND (owner)-[:OWNS]->(target)
     WITH owner, moved, target,
       CASE WHEN target IS NULL THEN []
         ELSE [target.id] + COLLECT { MATCH (target)-[:CHILD_OF]->+(ancestor:Box) RETURN ancestor.id } END AS chain
     WITH owner, moved, target, chain,
       CASE WHEN target IS NULL THEN coalesce(owner.root_collection_visibility, 'private')
         ELSE coalesce(target.collection_visibility, 'private') END AS capCollection,
       CASE WHEN target IS NULL THEN coalesce(owner.root_wishlist_visibility, 'private')
         ELSE coalesce(target.wishlist_visibility, 'private') END AS capWishlist
     WITH owner, moved, target, capCollection, capWishlist,
       CASE
         WHEN size(moved) <> size($boxIds) THEN 'not_owned'
         WHEN $targetId IS NOT NULL AND $targetId IN $boxIds THEN 'self'
         WHEN $targetId IS NOT NULL AND target IS NULL THEN 'target_missing'
         WHEN any(id IN $boxIds WHERE id IN chain) THEN head([id IN $boxIds WHERE id IN chain | 'cycle:' + id])
         // guard_box_tree: a box left non-private after the clamp needs an owner who can publish.
         WHEN ${OWNER_CANNOT_PUBLISH} AND any(b IN moved WHERE
             (${rank("b.collection_visibility")} > 0 AND ${rank("capCollection")} > 0)
             OR (${rank("b.wishlist_visibility")} > 0 AND ${rank("capWishlist")} > 0))
           THEN 'publication_unavailable'
         ELSE 'ok'
       END AS status
     CALL (owner, moved, target, status, capCollection, capWishlist) {
       UNWIND CASE WHEN status = 'ok' THEN moved ELSE [] END AS b
       OPTIONAL MATCH (b)-[oldParent:CHILD_OF]->(:Box)
       OPTIONAL MATCH (:User)-[oldRoot:ROOT_BOX]->(b)
       DELETE oldParent, oldRoot
       FOREACH (_ IN CASE WHEN target IS NULL THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_BOX]->(b))
       FOREACH (container IN CASE WHEN target IS NULL THEN [] ELSE [target] END | CREATE (b)-[:CHILD_OF]->(container))
       SET b.collection_visibility = CASE WHEN ${rank("b.collection_visibility")} > ${rank("capCollection")}
             THEN capCollection ELSE b.collection_visibility END,
           b.wishlist_visibility = CASE WHEN ${rank("b.wishlist_visibility")} > ${rank("capWishlist")}
             THEN capWishlist ELSE b.wishlist_visibility END,
           b.updated_at = datetime()
       RETURN collect(b) AS reparented
     }
     CALL (reparented) {
       UNWIND reparented AS b
       MATCH (b)<-[:CHILD_OF]-+(d:Box)
       WHERE ${rank("d.collection_visibility")} > ${rank("b.collection_visibility")}
          OR ${rank("d.wishlist_visibility")} > ${rank("b.wishlist_visibility")}
       SET d.collection_visibility = CASE WHEN ${rank("d.collection_visibility")} > ${rank("b.collection_visibility")}
             THEN b.collection_visibility ELSE d.collection_visibility END,
           d.wishlist_visibility = CASE WHEN ${rank("d.wishlist_visibility")} > ${rank("b.wishlist_visibility")}
             THEN b.wishlist_visibility ELSE d.wishlist_visibility END,
           d.updated_at = datetime()
       RETURN count(d) AS clamped
     }
     FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, size(reparented) AS movedCount`,
    { userId, boxIds: boxIds.map(lower), targetId: targetParentBoxId === null ? null : lower(targetParentBoxId) }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const status = rows[0].status as string
  if (status === "not_owned") throw new Error("Some boxes not found or do not belong to user")
  if (status === "self") throw new Error("A box cannot be moved into itself")
  if (status === "target_missing") throw new SingleRowMissingError()
  if (status === "publication_unavailable") throw new PublicationUnavailableError()
  if (status.indexOf("cycle:") === 0) {
    throw new Error(`Cannot move box ${status.slice("cycle:".length)} into its own descendant`)
  }
  return { movedCount: boxIds.length }
}

/**
 * Rename / redescribe one box: what the box dialog's direct
 * `.from("boxes").update({ name, description })` does. Like that update, a box
 * that is not the user's is silently left alone (and no revision is bumped).
 * Returns whether a box was updated.
 */
export async function updateGraphBoxIdentity(userId: string, boxId: string, identity: BoxIdentity): Promise<boolean> {
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (b:Box {id: $boxId}) WHERE b.user_id = $userId AND (owner)-[:OWNS]->(b)
     WITH owner, b,
       b IS NOT NULL AND ${OWNER_CANNOT_PUBLISH}
         AND (b.collection_visibility <> 'private' OR b.wishlist_visibility <> 'private') AS blocked
     FOREACH (box IN CASE WHEN b IS NULL OR blocked THEN [] ELSE [b] END |
       SET box.name = $name, box.description = $description, box.updated_at = datetime(),
           owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN b IS NOT NULL AS found, blocked`,
    { userId, boxId: lower(boxId), name: identity.name, description: identity.description }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  if (rows[0].blocked === true) throw new PublicationUnavailableError()
  return rows[0].found === true
}

/**
 * One level of the box picker in one round trip: the current box (when it is
 * the user's) and its children, or the top-level boxes when `boxId` is null.
 */
export async function getGraphPickerLevel(userId: string, boxId: string | null): Promise<BoxPickerLevel> {
  const rows = await readRows(
    `OPTIONAL MATCH (current:Box {id: $boxId}) WHERE current.user_id = $userId
     OPTIONAL MATCH (current)-[:CHILD_OF]->(currentParent:Box)
     RETURN current, currentParent.id AS current_parent_id,
       CASE WHEN $boxId IS NULL
         THEN COLLECT { MATCH (:User {id: $userId})-[:ROOT_BOX]->(c:Box) RETURN c ORDER BY c.position, c.id }
         ELSE COLLECT { MATCH (c:Box)-[:CHILD_OF]->(:Box {id: $boxId}) WHERE c.user_id = $userId RETURN c ORDER BY c.position, c.id }
       END AS children`,
    { userId, boxId: boxId === null ? null : lower(boxId) }
  )
  const row = rows[0] ?? {}
  return {
    currentBox: row.current ? (mapBox(row.current, row.current_parent_id) as unknown as Box) : null,
    childBoxes: ((row.children as unknown[] | null) ?? []).map(
      (child) => mapBox(child, boxId === null ? null : lower(boxId)) as unknown as Box
    ),
  }
}

async function ownedIds(label: "Box" | "Item" | "Tag", userId: string, ids: string[]): Promise<Set<string>> {
  const unique = Array.from(new Set(ids.filter(Boolean).map(lower)))
  if (unique.length === 0) return new Set<string>()
  // `label` is one of three fixed strings, never request input.
  const rows = await readRows(
    `MATCH (n:${label}) WHERE n.id IN $ids AND n.user_id = $userId RETURN n.id AS id`,
    { userId, ids: unique }
  )
  return new Set(rows.map((row) => row.id as string))
}

/** Which of `boxIds` are boxes the user owns. */
export function graphOwnedBoxIds(userId: string, boxIds: string[]): Promise<Set<string>> {
  return ownedIds("Box", userId, boxIds)
}

/** Which of `itemIds` are items the user owns. */
export function graphOwnedItemIds(userId: string, itemIds: string[]): Promise<Set<string>> {
  return ownedIds("Item", userId, itemIds)
}

/** Which of `tagIds` are tags the user owns. */
export function graphOwnedTagIds(userId: string, tagIds: string[]): Promise<Set<string>> {
  return ownedIds("Tag", userId, tagIds)
}
