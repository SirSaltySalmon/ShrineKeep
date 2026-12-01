import { readRows, writeRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { blockedBetween, InvalidInputSyntaxError, NOW, publishable, uuidArg } from "./social_shared"

/**
 * Neo4j port of `public.social_mark_read(p_actor_id, p_notification_ids,
 * p_all_visible)` (final definition: `20260907144600_social_list_reads.sql`).
 *
 * Marks the actor's unread notifications read: the listed ids, or every one
 * from a publishable, unblocked actor. The revision moves only when something
 * changed. One auto-committed statement that takes the account lock first.
 */
const MARK = `
MATCH (owner:User {id: $userId})
SET owner.lock_nonce = randomUUID()
WITH owner, ${NOW} AS now
CALL (owner, now) {
  MATCH (owner)<-[:TO]-(n:Notification)
  WHERE n.read_at IS NULL AND CASE WHEN $allVisible
    THEN EXISTS { MATCH (n)-[:FROM]->(x:User) WHERE ${publishable("x")} AND NOT ${blockedBetween("owner", "x")} }
    ELSE n.id IN $ids END
  SET n.read_at = now
  RETURN count(n) AS changed
}
SET owner.sharing_revision = CASE WHEN changed > 0 THEN coalesce(owner.sharing_revision, 0) + 1 ELSE owner.sharing_revision END
RETURN toString(coalesce(owner.sharing_revision, 0)) AS revision`

const EXISTS_QUERY = "MATCH (u:User {id: $userId}) RETURN u.id AS id"

function booleanArg(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const text = value.trim().toLowerCase()
    if (["t", "true", "y", "yes", "on", "1"].includes(text)) return true
    if (["f", "false", "n", "no", "off", "0"].includes(text)) return false
  }
  throw new InvalidInputSyntaxError("boolean", value)
}

function uuidArrayArg(value: unknown): (string | null)[] | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value)) throw new InvalidInputSyntaxError("uuid[]", value)
  return value.map((id) => uuidArg(id))
}

const handler: GraphRpcHandler = async (args) => {
  const userId = uuidArg(args.p_actor_id)
  const ids = uuidArrayArg(args.p_notification_ids)
  // The SQL parameter defaults to false when the argument is left out.
  const allVisible = args.p_all_visible === undefined ? false : booleanArg(args.p_all_visible)
  if (userId === null) return fail("authentication_required", 401)

  const invalid =
    (allVisible !== true && !(ids === null || (ids.length >= 1 && ids.length <= 100))) ||
    (allVisible === true && ids !== null)
  if (invalid) {
    // The SQL reports a missing actor before it looks at the other arguments.
    const found = await readRows(EXISTS_QUERY, { userId })
    return found.length === 0 ? fail("not_found", 404) : fail("invalid_input", 400)
  }

  const [row] = await writeRows(MARK, {
    userId,
    allVisible: allVisible === true,
    ids: (ids ?? []).filter((id): id is string => id !== null),
  })
  if (!row) return fail("not_found", 404)
  return ok({ revision: row.revision as string })
}

export default handler
