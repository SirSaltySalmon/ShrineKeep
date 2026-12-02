import { readRows } from "@/lib/graph/tx"
import { ok, type GraphRpcHandler } from "./shared"
import { contextCypher, invalidInput, notFound, requireArgs, textArg, uuidArg } from "./sharing_visibility"

/**
 * Neo4j port of `public.sharing_resolve_wishlist_token(p_token, p_viewer_id)`
 * (final definition: `20260908200000_owner_profile_and_link_toggle.sql`).
 *
 * The owner id behind a wishlist share link, only when the link is enabled,
 * the token matches, and the owner passes the `sharing_read_context` gate for
 * this viewer (publishable, no block either way). One read statement, through
 * the unique `User.wishlist_share_token` constraint's index.
 */

const TOKEN = /^[A-Za-z0-9_-]{8,128}$/

const STATEMENT = `${contextCypher(
  "OPTIONAL MATCH (owner:User {wishlist_share_token: $token}) WHERE owner.wishlist_link_enabled = true"
)}
RETURN owner.id AS ownerId, ok`

const handler: GraphRpcHandler = async (args) => {
  requireArgs("sharing_resolve_wishlist_token", args, ["p_token", "p_viewer_id"])
  const token = textArg(args.p_token)
  const viewerId = uuidArg(args.p_viewer_id)
  if (token === null || !TOKEN.test(token)) return invalidInput()

  const [row] = await readRows(STATEMENT, { token, viewerId })
  if (!row || typeof row.ownerId !== "string" || row.ok !== true) return notFound()
  return ok({ ownerId: row.ownerId })
}

export default handler
