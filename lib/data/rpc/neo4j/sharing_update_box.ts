import { audienceRankCypher as rank } from "@/lib/graph/audience"
import { LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import {
  audienceArg,
  bigintArg,
  booleanArg,
  narrowerCypher as narrower,
  publishableCypher,
  uuidArg,
} from "./sharing_settings_shared"

/**
 * Neo4j port of `public.sharing_update_box(p_actor_id, p_box_id,
 * p_collection_visibility, p_share_financials, p_wishlist_visibility,
 * p_apply_descendants, p_expected_revision, p_expected_descendant_count)`
 * (final definition: `20260908150000_audience_ceiling.sql`), with the work the
 * `boxes` triggers do around it:
 *
 * - `sharing_preview_box` first: an owner who cannot publish (sandbox or
 *   `public_access_disabled_at`) is `mutation_forbidden`, a box that is not the
 *   actor's is `not_found`, a box on a `CHILD_OF` cycle is `invalid_input`;
 * - a stale revision or a changed descendant count is `revision_conflict`;
 * - `guard_box_tree`: widening beyond the container (the parent box, or the
 *   user's root values for a top-level box) is `privacy_conflict`;
 * - `clamp_narrowed_subtrees`: when either audience narrows, every descendant
 *   wider than the new values is clamped to them;
 * - `p_apply_descendants` copies `share_financials` to the whole subtree.
 *
 * One auto-committed statement: it takes the account lock, decides, and writes
 * only when nothing refused. The revision moves forward by one on success (the
 * SQL bumps once per box UPDATE statement, so by one to three; callers treat it
 * as an opaque token) and not at all on a refusal.
 */

const UPDATE = `
${LOCK_OWNER}
OPTIONAL MATCH (owner)-[:OWNS]->(box:Box {id: $boxId})
OPTIONAL MATCH (box)-[:CHILD_OF]->(parent:Box)
WITH owner, box, ${publishableCypher("owner")} AS publishable,
  CASE WHEN box IS NULL THEN false ELSE EXISTS { MATCH (box)-[:CHILD_OF]->+(box) } END AS cyclic,
  CASE WHEN box IS NULL THEN [] ELSE COLLECT {
    MATCH path = (box)<-[:CHILD_OF]-+(d:Box {user_id: $userId})
    WHERE d <> box AND all(n IN nodes(path) WHERE n.user_id = $userId)
    RETURN DISTINCT d
  } END AS descendants,
  // container_audience: the root values for a top-level box; a parent of another owner fails closed as private.
  CASE WHEN parent IS NULL THEN owner.root_collection_visibility WHEN parent.user_id <> $userId THEN 'private' ELSE parent.collection_visibility END AS collectionCeiling,
  CASE WHEN parent IS NULL THEN owner.root_wishlist_visibility WHEN parent.user_id <> $userId THEN 'private' ELSE parent.wishlist_visibility END AS wishlistCeiling
WITH owner, box, descendants,
  CASE
    WHEN NOT publishable THEN 'mutation_forbidden'
    WHEN box IS NULL THEN 'not_found'
    WHEN cyclic THEN 'invalid_input'
    WHEN toString(coalesce(owner.sharing_revision, 0)) <> $expectedRevision OR size(descendants) <> $expectedDescendantCount THEN 'revision_conflict'
    WHEN ${rank("$cv")} > ${rank("collectionCeiling")} OR ${rank("$wv")} > ${rank("wishlistCeiling")} THEN 'privacy_conflict'
    ELSE null
  END AS refusal
WITH owner, box, descendants, refusal,
  refusal IS NULL AND (${rank("$cv")} < ${rank("box.collection_visibility")} OR ${rank("$wv")} < ${rank("box.wishlist_visibility")}) AS narrowed
FOREACH (_ IN CASE WHEN refusal IS NULL THEN [1] ELSE [] END |
  SET box.collection_visibility = $cv,
      box.wishlist_visibility = $wv,
      box.share_financials = $sf,
      box.updated_at = datetime()
)
CALL (descendants, refusal, narrowed) {
  UNWIND CASE WHEN refusal IS NULL THEN descendants ELSE [] END AS d
  WITH d, narrowed AND (${rank("d.collection_visibility")} > ${rank("$cv")} OR ${rank("d.wishlist_visibility")} > ${rank("$wv")}) AS clamp
  WHERE clamp OR $apply
  SET d.collection_visibility = CASE WHEN clamp THEN ${narrower("d.collection_visibility", "$cv")} ELSE d.collection_visibility END,
      d.wishlist_visibility = CASE WHEN clamp THEN ${narrower("d.wishlist_visibility", "$wv")} ELSE d.wishlist_visibility END,
      d.share_financials = CASE WHEN $apply THEN $sf ELSE d.share_financials END,
      d.updated_at = datetime()
}
SET owner.sharing_revision = CASE WHEN refusal IS NULL THEN coalesce(owner.sharing_revision, 0) + 1 ELSE owner.sharing_revision END
RETURN refusal, toString(owner.sharing_revision) AS revision`

const STATUS: Record<string, number> = {
  mutation_forbidden: 403,
  not_found: 404,
  invalid_input: 400,
  revision_conflict: 409,
  privacy_conflict: 409,
}

const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const userId = uuidArg(args.p_actor_id)
  const boxId = uuidArg(args.p_box_id)
  const cv = audienceArg(args.p_collection_visibility)
  const sf = booleanArg(args.p_share_financials)
  const wv = audienceArg(args.p_wishlist_visibility)
  const apply = booleanArg(args.p_apply_descendants)
  const expectedRevision = bigintArg(args.p_expected_revision)
  const expectedDescendantCount = bigintArg(args.p_expected_descendant_count)

  // The SQL validates its inputs before it looks at the actor.
  if (
    cv === null ||
    sf === null ||
    wv === null ||
    apply === null ||
    expectedRevision === null ||
    expectedRevision.startsWith("-") ||
    expectedDescendantCount === null ||
    expectedDescendantCount.startsWith("-")
  ) {
    return fail("invalid_input", 400)
  }
  if (userId === null) return fail("authentication_required", 401)
  // No box has more descendants than a JavaScript number can count; a larger expectation is simply wrong.
  const count = Number(expectedDescendantCount)
  const descendantCount = Number.isSafeInteger(count) ? count : -1

  const [row] = await writeRows(UPDATE, {
    userId,
    boxId,
    cv,
    sf,
    wv,
    apply,
    expectedRevision,
    expectedDescendantCount: descendantCount,
  })
  // No row: the actor has no User node, which the SQL reports as an owner who cannot publish.
  if (!row) return fail("mutation_forbidden", 403)
  const refusal = row.refusal
  if (typeof refusal === "string") return fail(refusal, STATUS[refusal] ?? 400)
  return ok({ revision: String(row.revision) })
}

export default handler
