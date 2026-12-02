import { GraphDomainError, GraphUserMissingError, LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { PgLikeError } from "./pg-errors"
import type { PastePlan } from "./paste-payload"

/** `NOT sharing_private.owner_is_publishable(owner)` for a statement with the user bound as `owner`. */
const OWNER_CANNOT_PUBLISH = "(coalesce(owner.is_sandbox, false) OR owner.public_access_disabled_at IS NOT NULL)"

export interface PasteResult {
  created_box_ids: string[]
  created_items: number
}

/**
 * Create the pasted trees in one statement, the write half of
 * `paste_box_trees_atomic`:
 *
 * - takes the account lock first and bumps `sharing_revision` once, only when
 *   everything is written;
 * - the target parent must be the user's box (`invalid parent`, as
 *   `guard_box_tree` raises on the first root insert);
 * - every new box copies `collection_visibility`, `wishlist_visibility` and
 *   `share_financials` from its container. All boxes of a paste share one:
 *   roots sit in the target (or at the top level, where the user's root
 *   settings apply) and children copy their new parent, which copied it;
 * - a non-private box needs an owner who may publish (`publication unavailable`);
 * - the cap counts the user's collection items inside the same statement;
 * - collection items go in their box, wishlist items target it, tags are
 *   linked only when they are the user's, photos copy url, storage path and
 *   thumbnail flag (never files) plus the `asset_id` the handler resolved on
 *   the server (never the payload's), value points come from the payload or, when
 *   it has none, one point from `current_value`.
 *
 * Nothing is written when a check fails. `cap` is `item_cap_for_user` (null:
 * uncapped); the caller reads it from Postgres, where subscriptions live.
 */
export async function pasteGraphBoxTrees(
  userId: string,
  targetParentBoxId: string | null,
  plan: PastePlan,
  cap: number | null
): Promise<PasteResult> {
  const capped = plan.collectionItemCount > 0 && cap !== null
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (target:Box {id: $targetId}) WHERE target.user_id = $userId AND (owner)-[:OWNS]->(target)
     WITH owner, target,
       CASE WHEN target IS NULL THEN coalesce(owner.root_collection_visibility, 'private')
         ELSE coalesce(target.collection_visibility, 'private') END AS collection,
       CASE WHEN target IS NULL THEN coalesce(owner.root_wishlist_visibility, 'private')
         ELSE coalesce(target.wishlist_visibility, 'private') END AS wishlist,
       CASE WHEN target IS NULL THEN coalesce(owner.root_share_financials, false)
         ELSE coalesce(target.share_financials, false) END AS share,
       CASE WHEN $capped
         THEN COUNT { MATCH (owner)-[:OWNS]->(x:Item) WHERE x.user_id = $userId AND x.is_wishlist = false }
         ELSE 0 END AS current,
       COLLECT { MATCH (owner)-[:OWNS]->(t:Tag) WHERE t.id IN $tagIds AND t.user_id = $userId RETURN t } AS tags
     WITH owner, target, collection, wishlist, share, current, tags,
       CASE
         WHEN $hasRoots AND $targetId IS NOT NULL AND target IS NULL THEN 'invalid_parent'
         WHEN $hasRoots AND ${OWNER_CANNOT_PUBLISH} AND (collection <> 'private' OR wishlist <> 'private')
           THEN 'publication_unavailable'
         WHEN $unresolved THEN 'unresolved'
         WHEN $capped AND current + $newItems > $cap THEN 'cap'
         WHEN $late THEN 'late'
         ELSE 'ok'
       END AS status
     CALL (owner, status, collection, wishlist, share) {
       UNWIND CASE WHEN status = 'ok' THEN $boxes ELSE [] END AS spec
       CREATE (b:Box {
         id: randomUUID(),
         user_id: $userId,
         name: spec.name,
         position: toInteger(spec.position),
         collection_visibility: collection,
         wishlist_visibility: wishlist,
         share_financials: share,
         created_at: datetime(),
         updated_at: datetime()
       })
       SET b.description = spec.description
       CREATE (owner)-[:OWNS]->(b)
       WITH spec, b ORDER BY toInteger(spec.idx)
       RETURN collect(b) AS boxes
     }
     CALL (owner, target, boxes) {
       UNWIND CASE WHEN size(boxes) > 0 THEN $boxes ELSE [] END AS spec
       WITH owner, target, boxes[toInteger(spec.idx)] AS b,
         CASE WHEN spec.parent_idx IS NULL THEN null ELSE boxes[toInteger(spec.parent_idx)] END AS parent
       FOREACH (container IN CASE WHEN parent IS NOT NULL THEN [parent] WHEN target IS NOT NULL THEN [target] ELSE [] END |
         CREATE (b)-[:CHILD_OF]->(container))
       FOREACH (_ IN CASE WHEN parent IS NULL AND target IS NULL THEN [1] ELSE [] END | CREATE (owner)-[:ROOT_BOX]->(b))
       RETURN count(b) AS linked
     }
     CALL (owner, boxes, tags) {
       UNWIND CASE WHEN size(boxes) > 0 THEN $items ELSE [] END AS spec
       WITH owner, tags, spec, boxes[toInteger(spec.box_idx)] AS box
       CREATE (i:Item {
         id: randomUUID(),
         user_id: $userId,
         name: spec.name,
         is_wishlist: spec.is_wishlist,
         position: toInteger(spec.position),
         created_at: datetime(),
         updated_at: datetime()
       })
       SET i.description = spec.description,
           i.thumbnail_url = spec.thumbnail_url,
           i.current_value = spec.current_value,
           i.acquisition_date = date(spec.acquisition_date),
           i.acquisition_price = spec.acquisition_price,
           i.expected_price = spec.expected_price
       CREATE (owner)-[:OWNS]->(i)
       FOREACH (_ IN CASE WHEN spec.is_wishlist THEN [] ELSE [1] END | CREATE (i)-[:IN_BOX]->(box))
       FOREACH (_ IN CASE WHEN spec.is_wishlist THEN [1] ELSE [] END | CREATE (i)-[:WISHLIST_FOR]->(box))
       FOREACH (photo IN spec.photos |
         CREATE (p:Photo)
         SET p = photo, p.id = randomUUID(), p.uploaded_at = datetime()
         CREATE (i)-[:HAS_PHOTO]->(p))
       FOREACH (tag IN [t IN tags WHERE t.id IN spec.tag_ids] | CREATE (i)-[:TAGGED]->(tag))
       FOREACH (point IN spec.history |
         CREATE (i)-[:HAS_VALUE]->(:ValuePoint {
           id: randomUUID(),
           value: toFloat(point.value),
           recorded_at: coalesce(datetime(point.recorded_at), datetime())
         }))
       RETURN count(i) AS created
     }
     FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     RETURN status, current, [k IN $rootOrder | boxes[toInteger(k)].id] AS root_ids`,
    {
      userId,
      targetId: targetParentBoxId,
      hasRoots: plan.rootOrder.length > 0,
      unresolved: plan.unresolved,
      capped,
      cap,
      newItems: plan.collectionItemCount,
      late: plan.lateError !== null,
      tagIds: plan.tagIds,
      boxes: plan.boxes,
      items: plan.items,
      rootOrder: plan.rootOrder,
    }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const status = rows[0].status as string
  if (status === "invalid_parent") throw new PgLikeError("invalid parent", "23514")
  if (status === "publication_unavailable") throw new PgLikeError("publication unavailable", "42501")
  if (status === "unresolved") throw new GraphDomainError("failed to resolve full box tree")
  if (status === "cap") throw new GraphDomainError(`item_limit_reached:${Number(rows[0].current)}:${cap}`)
  if (status === "late") throw plan.lateError as Error
  return { created_box_ids: rows[0].root_ids as string[], created_items: plan.createdItems }
}
