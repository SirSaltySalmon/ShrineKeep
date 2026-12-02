import { readRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { pgBtrim, uuidArg, WISHLIST_COUNTS } from "./sharing_settings_shared"

/**
 * Neo4j port of `public.sharing_read_owner_settings(p_actor_id)` (final
 * definition: `20260908210000_unify_display_name.sql`): the owner's display
 * name, bio, style flag, wishlist link and token, root audiences, revision,
 * and how many of their wishlist items a guest can see.
 *
 * The SQL takes the account lock to read a consistent set; one auto-committed
 * read statement is already consistent in the graph.
 */

const READ = `
MATCH (owner:User {id: $userId})
RETURN toString(coalesce(owner.sharing_revision, 0)) AS revision,
  owner.name AS name,
  coalesce(owner.bio, '') AS bio,
  coalesce(owner.profile_share_style, false) AS profileShareStyle,
  coalesce(owner.wishlist_link_enabled, false) AS wishlistLinkEnabled,
  owner.wishlist_share_token AS wishlistShareToken,
  coalesce(owner.root_collection_visibility, 'private') AS rootCollection,
  coalesce(owner.root_share_financials, false) AS rootFinancials,
  coalesce(owner.root_wishlist_visibility, 'private') AS rootWishlist,
  ${WISHLIST_COUNTS}`

const handler: GraphRpcHandler = async (args) => {
  const userId = uuidArg(args.p_actor_id)
  if (userId === null) return fail("authentication_required", 401)

  const [row] = await readRows(READ, { userId })
  if (!row) return fail("not_found", 404)

  const nickname = pgBtrim(typeof row.name === "string" ? row.name : "")
  return ok({
    revision: String(row.revision),
    nickname: nickname === "" ? null : nickname,
    bio: row.bio,
    profileShareStyle: row.profileShareStyle,
    wishlistLinkEnabled: row.wishlistLinkEnabled,
    wishlistShareToken: row.wishlistShareToken ?? null,
    root: {
      collectionVisibility: row.rootCollection,
      shareFinancials: row.rootFinancials,
      wishlistVisibility: row.rootWishlist,
    },
    wishlistGuestVisibleCount: Number(row.wishlistVisible),
    wishlistGuestTotalCount: Number(row.wishlistTotal),
  })
}

export default handler
