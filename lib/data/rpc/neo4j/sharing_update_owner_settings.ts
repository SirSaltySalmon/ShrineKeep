import { audienceRankCypher as rank } from "@/lib/graph/audience"
import { LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import {
  audienceArg,
  bigintArg,
  booleanArg,
  charLength,
  narrowerCypher as narrower,
  pgBtrim,
  publishableCypher,
  textArg,
  uuidArg,
  WISHLIST_COUNTS,
} from "./sharing_settings_shared"

/**
 * Neo4j port of `public.sharing_update_owner_settings(p_actor_id, p_nickname,
 * p_bio, p_profile_share_style, p_root_collection_visibility,
 * p_root_share_financials, p_root_wishlist_visibility, p_wishlist_link_enabled,
 * p_wishlist_share_token, p_expected_revision)` (final definition:
 * `20260908210000_unify_display_name.sql`), with the
 * `clamp_top_level_on_root_narrow` and `clamp_narrowed_subtrees` triggers:
 * narrowing a root audience clamps the top-level boxes wider than it and,
 * through each clamped box, its wider descendants.
 *
 * The wishlist token is written only when the link is switched on and no token
 * is stored yet (it is kept when the link goes off). Tokens are unique across
 * users (`user_wishlist_share_token` in the graph); a taken token fails the
 * statement, which is reported as Postgres reports the `UNIQUE` violation
 * (an error with code `23505`, not an envelope), and nothing is written.
 *
 * Everything is one auto-committed graph statement that takes the account lock
 * first and writes nothing on a refusal. The display name also lives in
 * Postgres (`users.name` is read from there by account pages and other parts
 * of the app), so after the graph write commits it is written to `users.name`
 * as well, through the service client. That second write is best effort: the
 * graph save has already committed, so a Postgres failure is logged, not
 * returned.
 */

const UPDATE = `
${LOCK_OWNER}
WITH owner,
  CASE
    WHEN toString(coalesce(owner.sharing_revision, 0)) <> $expectedRevision THEN 'revision_conflict'
    WHEN $publishing AND NOT ${publishableCypher("owner")} THEN 'mutation_forbidden'
    WHEN $linkEnabled AND owner.wishlist_share_token IS NULL AND $token IS NULL THEN 'invalid_input'
    ELSE null
  END AS refusal,
  CASE WHEN $linkEnabled AND owner.wishlist_share_token IS NULL THEN $token ELSE owner.wishlist_share_token END AS token
FOREACH (_ IN CASE WHEN refusal IS NULL THEN [1] ELSE [] END |
  SET owner.name = $name,
      owner.bio = $bio,
      owner.profile_share_style = $style,
      owner.root_collection_visibility = $rootCollection,
      owner.root_share_financials = $rootFinancials,
      owner.root_wishlist_visibility = $rootWishlist,
      owner.wishlist_link_enabled = $linkEnabled,
      owner.wishlist_share_token = token,
      owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1,
      owner.updated_at = datetime()
)
CALL (owner, refusal) {
  MATCH (owner)-[:ROOT_BOX]->(top:Box {user_id: $userId})
  WHERE refusal IS NULL
    AND (${rank("top.collection_visibility")} > ${rank("$rootCollection")} OR ${rank("top.wishlist_visibility")} > ${rank("$rootWishlist")})
  SET top.collection_visibility = ${narrower("top.collection_visibility", "$rootCollection")},
      top.wishlist_visibility = ${narrower("top.wishlist_visibility", "$rootWishlist")},
      top.updated_at = datetime()
  WITH top
  MATCH path = (top)<-[:CHILD_OF]-+(d:Box {user_id: $userId})
  WHERE d <> top AND all(n IN nodes(path) WHERE n.user_id = $userId)
    AND (${rank("d.collection_visibility")} > ${rank("top.collection_visibility")} OR ${rank("d.wishlist_visibility")} > ${rank("top.wishlist_visibility")})
  WITH DISTINCT top, d
  SET d.collection_visibility = ${narrower("d.collection_visibility", "top.collection_visibility")},
      d.wishlist_visibility = ${narrower("d.wishlist_visibility", "top.wishlist_visibility")},
      d.updated_at = datetime()
}
RETURN refusal, toString(owner.sharing_revision) AS revision, owner.wishlist_share_token AS wishlistShareToken,
  ${WISHLIST_COUNTS}`

const STATUS: Record<string, number> = { revision_conflict: 409, mutation_forbidden: 403, invalid_input: 400 }
const TOKEN = /^[A-Za-z0-9_-]+$/

/** What Postgres raises for a token another user already has. */
class UniqueViolationError extends Error {
  readonly code = "23505"
  constructor() {
    super('duplicate key value violates unique constraint "user_settings_wishlist_share_token_key"')
    this.name = "UniqueViolationError"
  }
}

function isTokenConstraintViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "Neo.ClientError.Schema.ConstraintValidationFailed" &&
    String((error as { message?: unknown }).message).indexOf("wishlist_share_token") >= 0
  )
}

/**
 * Keep `users.name` in Postgres equal to the graph's display name. Runs after
 * the graph write has committed, so a failure here must not turn the save into
 * an error: the caller would retry with a revision that is already stale. It
 * is logged instead; the next save writes the name again.
 */
async function writePostgresName(userId: string, name: string): Promise<void> {
  try {
    // Imported here so tests and scripts that never reach this point need no Supabase credentials.
    const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
    const { error } = await createSupabaseServiceClient().from("users").update({ name }).eq("id", userId)
    if (error) throw error
  } catch (error) {
    console.error("sharing_update_owner_settings: users.name not updated in Postgres after the graph write", error)
  }
}

const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const userId = uuidArg(args.p_actor_id)
  const nickname = textArg(args.p_nickname)
  const bio = textArg(args.p_bio)
  const style = booleanArg(args.p_profile_share_style)
  const rootCollection = audienceArg(args.p_root_collection_visibility)
  const rootFinancials = booleanArg(args.p_root_share_financials)
  const rootWishlist = audienceArg(args.p_root_wishlist_visibility)
  const linkEnabled = booleanArg(args.p_wishlist_link_enabled)
  const token = textArg(args.p_wishlist_share_token)
  const expectedRevision = bigintArg(args.p_expected_revision)

  if (userId === null) return fail("authentication_required", 401)
  if (
    bio === null ||
    charLength(bio) > 500 ||
    style === null ||
    rootCollection === null ||
    rootFinancials === null ||
    rootWishlist === null ||
    linkEnabled === null ||
    expectedRevision === null ||
    expectedRevision.startsWith("-")
  ) {
    return fail("invalid_input", 400)
  }
  const trimmed = pgBtrim(nickname ?? "")
  const displayName = trimmed === "" ? null : trimmed
  if (displayName !== null && charLength(displayName) > 64) return fail("invalid_input", 400)
  if (token !== null && (charLength(token) < 8 || charLength(token) > 128 || !TOKEN.test(token))) {
    return fail("invalid_input", 400)
  }

  const publishing = linkEnabled || rootCollection !== "private" || rootWishlist !== "private" || style
  const name = displayName ?? ""
  let row: Record<string, unknown> | undefined
  try {
    ;[row] = await writeRows(UPDATE, {
      userId,
      expectedRevision,
      publishing,
      name,
      bio,
      style,
      rootCollection,
      rootFinancials,
      rootWishlist,
      linkEnabled,
      token,
    })
  } catch (error) {
    if (isTokenConstraintViolation(error)) throw new UniqueViolationError()
    throw error
  }
  if (!row) return fail("not_found", 404)
  const refusal = row.refusal
  if (typeof refusal === "string") return fail(refusal, STATUS[refusal] ?? 400)

  await writePostgresName(userId, name)
  return ok({
    revision: String(row.revision),
    wishlistShareToken: row.wishlistShareToken ?? null,
    wishlistGuestVisibleCount: Number(row.wishlistVisible),
    wishlistGuestTotalCount: Number(row.wishlistTotal),
  })
}

export default handler
