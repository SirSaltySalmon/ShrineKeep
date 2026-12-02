import { audienceRankCypher as rank } from "@/lib/graph/audience"
import { readRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { audienceArg, booleanArg, publishableCypher, uuidArg } from "./sharing_settings_shared"

/**
 * Neo4j port of `public.sharing_preview_box(p_actor_id, p_box_id,
 * p_collection_visibility, p_share_financials, p_wishlist_visibility,
 * p_apply_descendants)` (final definition: `20260908150000_audience_ceiling.sql`).
 *
 * Returns the box's settings, its descendant count and the current revision,
 * plus `affectedCount` when all four new settings are supplied: the box itself
 * when any of its values change, and each descendant that is wider than the
 * new audiences (it would be clamped) or, with `p_apply_descendants`, whose
 * `share_financials` differs.
 *
 * One read statement anchored on the actor; every descendant is matched with
 * the actor's `user_id`. The SQL takes the account lock here; a plain read is
 * enough in the graph, and `sharing_update_box` re-checks everything under the
 * lock.
 */

const PREVIEW = `
OPTIONAL MATCH (owner:User {id: $userId})
OPTIONAL MATCH (owner)-[:OWNS]->(box:Box {id: $boxId})
WITH owner, box, ${publishableCypher("owner")} AS publishable,
  CASE WHEN box IS NULL THEN false ELSE EXISTS { MATCH (box)-[:CHILD_OF]->+(box) } END AS cyclic,
  CASE WHEN box IS NULL THEN [] ELSE COLLECT {
    MATCH path = (box)<-[:CHILD_OF]-+(d:Box {user_id: $userId})
    WHERE d <> box AND all(n IN nodes(path) WHERE n.user_id = $userId)
    RETURN DISTINCT d
  } END AS descendants
RETURN publishable, box IS NOT NULL AS found, cyclic,
  toString(coalesce(owner.sharing_revision, 0)) AS revision,
  size(descendants) AS descendantCount,
  coalesce(box.collection_visibility, 'private') AS collectionVisibility,
  coalesce(box.share_financials, false) AS shareFinancials,
  coalesce(box.wishlist_visibility, 'private') AS wishlistVisibility,
  CASE WHEN $withSettings AND box IS NOT NULL THEN
    (CASE WHEN coalesce(box.collection_visibility, '') <> $cv
            OR coalesce(box.wishlist_visibility, '') <> $wv
            OR coalesce(box.share_financials, false) <> $sf THEN 1 ELSE 0 END)
    + size([d IN descendants WHERE
        ${rank("d.collection_visibility")} > ${rank("$cv")}
        OR ${rank("d.wishlist_visibility")} > ${rank("$wv")}
        OR ($apply AND coalesce(d.share_financials, false) <> $sf)])
  END AS affectedCount`

const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const userId = uuidArg(args.p_actor_id)
  const boxId = uuidArg(args.p_box_id)
  const cv = audienceArg(args.p_collection_visibility)
  const sf = booleanArg(args.p_share_financials)
  const wv = audienceArg(args.p_wishlist_visibility)
  const apply = booleanArg(args.p_apply_descendants)

  if (userId === null) return fail("authentication_required", 401)
  const withSettings = cv !== null && sf !== null && wv !== null && apply !== null
  const [row] = await readRows(PREVIEW, { userId, boxId, cv, sf, wv, apply: apply === true, withSettings })

  if (!row || row.publishable !== true) return fail("mutation_forbidden", 403)
  if (row.found !== true) return fail("not_found", 404)
  if (row.cyclic === true) return fail("invalid_input", 400)

  const data: Record<string, unknown> = {
    revision: String(row.revision),
    descendantCount: Number(row.descendantCount),
    settings: {
      collectionVisibility: row.collectionVisibility,
      shareFinancials: row.shareFinancials,
      wishlistVisibility: row.wishlistVisibility,
    },
  }
  if (withSettings) data.affectedCount = Number(row.affectedCount ?? 0)
  return ok(data)
}

export default handler
