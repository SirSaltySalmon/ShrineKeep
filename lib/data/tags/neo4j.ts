import type { Tag, TagColor } from "@/lib/types"
import { mapTag } from "@/lib/graph/mappers"
import { GraphUserMissingError, LOCK_OWNER, writeRows } from "@/lib/graph/tx"
import { INVALID_TAG_ID, isTagColor, isUuid, type TagChanges } from "./types"

/**
 * Tag writes for neo4j mode. Each is one auto-committed statement anchored on
 * the acting user (there is no RLS behind it) that takes the account lock
 * first and bumps `sharing_revision` once when it changes something, as
 * `sharing_private.bump_tag_content_revision` does for every insert, update
 * and delete on `tags` that touches a row. A rejected write changes nothing.
 *
 * Reads are not here: `getDashboardData(...).listTags` already serves the
 * user's tags on both backends.
 */

export type GraphTagWrite =
  | { status: "ok"; tag: Tag }
  /** `UNIQUE(user_id, name)`: Postgres raises 23505. */
  | { status: "duplicate" }
  /** The route's `MAX_TAGS_PER_USER` check. */
  | { status: "limit" }
  /** No tag with that id among the user's: `.single()` fails with PGRST116 on the Supabase path. */
  | { status: "not_found" }

/** A request id that is not a UUID; the Supabase path fails with 22P02 for the same input. */
export class InvalidTagIdError extends Error {
  readonly code = "22P02"
  constructor() {
    super(INVALID_TAG_ID)
    this.name = "InvalidTagIdError"
  }
}

/** A colour outside `TAG_COLORS`; Postgres's check constraint fails with 23514. */
export class InvalidTagColorError extends Error {
  readonly code = "23514"
  constructor() {
    super('new row for relation "tags" violates check constraint "tags_color_check"')
    this.name = "InvalidTagColorError"
  }
}

/**
 * Neo4j's error for a write that breaks `tag_owner_name`. The statements check
 * the name under the account lock first, so this is a safety net; any other
 * constraint failure is rethrown rather than reported as a taken name.
 */
export function isDuplicateNameViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code !== "Neo.ClientError.Schema.ConstraintValidationFailed" || typeof message !== "string") return false
  return message.indexOf("tag_owner_name") >= 0 || (message.indexOf("`Tag`") >= 0 && message.indexOf("`name`") >= 0)
}

const BUMP_WHEN_OK = `FOREACH (_ IN CASE WHEN status = 'ok' THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)`

function result(rows: Record<string, unknown>[], userId: string): GraphTagWrite {
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const status = rows[0].status as GraphTagWrite["status"]
  if (status === "ok") return { status, tag: mapTag(rows[0].t) as unknown as Tag }
  return { status }
}

/**
 * Create a tag. Checks in the order the route does: the cap first, then the
 * name. Both checks run under the account lock, so unlike the Supabase path's
 * separate count they cannot race.
 */
export async function createGraphTag(
  userId: string,
  name: string,
  color: TagColor,
  maxTags: number
): Promise<GraphTagWrite> {
  if (!isTagColor(color)) throw new InvalidTagColorError()
  try {
    const rows = await writeRows(
      `${LOCK_OWNER}
       WITH owner,
         COUNT { (owner)-[:OWNS]->(x:Tag) WHERE x.user_id = $userId } AS tagCount,
         EXISTS { (owner)-[:OWNS]->(x:Tag {name: $name}) WHERE x.user_id = $userId } AS taken
       WITH owner, CASE WHEN tagCount >= $maxTags THEN 'limit' WHEN taken THEN 'duplicate' ELSE 'ok' END AS status
       CALL (owner, status) {
         UNWIND CASE WHEN status = 'ok' THEN [1] ELSE [] END AS _
         CREATE (t:Tag {id: randomUUID(), user_id: owner.id, name: $name, color: $color,
           created_at: datetime(), updated_at: datetime()})
         CREATE (owner)-[:OWNS]->(t)
         RETURN collect(t) AS created
       }
       ${BUMP_WHEN_OK}
       RETURN status, created[0] AS t`,
      { userId, name, color, maxTags }
    )
    return result(rows, userId)
  } catch (error) {
    if (isDuplicateNameViolation(error)) return { status: "duplicate" }
    throw error
  }
}

/**
 * Rename and/or recolour one of the user's tags. Bumps the revision whether or
 * not the tag is on any item: the Postgres trigger always counts the tag's own
 * owner. `updated_at` moves as the `update_tags_updated_at` trigger moves it.
 */
export async function updateGraphTag(userId: string, tagId: string, changes: TagChanges): Promise<GraphTagWrite> {
  if (!isUuid(tagId)) throw new InvalidTagIdError()
  if (changes.color !== undefined && !isTagColor(changes.color)) throw new InvalidTagColorError()
  const name = changes.name ?? null
  const color = changes.color ?? null
  try {
    const rows = await writeRows(
      `${LOCK_OWNER}
       OPTIONAL MATCH (owner)-[:OWNS]->(t:Tag {id: $tagId}) WHERE t.user_id = $userId
       WITH owner, t,
         CASE
           WHEN t IS NULL THEN 'not_found'
           WHEN $name IS NOT NULL
             AND EXISTS { (owner)-[:OWNS]->(other:Tag {name: $name}) WHERE other.user_id = $userId AND other <> t }
             THEN 'duplicate'
           ELSE 'ok'
         END AS status
       FOREACH (x IN CASE WHEN status = 'ok' THEN [t] ELSE [] END |
         SET x.name = coalesce($name, x.name), x.color = coalesce($color, x.color), x.updated_at = datetime())
       ${BUMP_WHEN_OK}
       RETURN status, t`,
      { userId, tagId: tagId.toLowerCase(), name, color }
    )
    return result(rows, userId)
  } catch (error) {
    if (isDuplicateNameViolation(error)) return { status: "duplicate" }
    throw error
  }
}

/**
 * Delete one of the user's tags and its `TAGGED` links in the same statement
 * (the `item_tags` cascade). Deleting nothing is not an error, as with the
 * Supabase delete; it then neither changes nor bumps anything.
 */
export async function deleteGraphTag(userId: string, tagId: string): Promise<{ deleted: boolean }> {
  if (!isUuid(tagId)) throw new InvalidTagIdError()
  const rows = await writeRows(
    `${LOCK_OWNER}
     OPTIONAL MATCH (owner)-[:OWNS]->(t:Tag {id: $tagId}) WHERE t.user_id = $userId
     WITH owner, t, CASE WHEN t IS NULL THEN 'not_found' ELSE 'ok' END AS status
     FOREACH (x IN CASE WHEN status = 'ok' THEN [t] ELSE [] END | DETACH DELETE x)
     ${BUMP_WHEN_OK}
     RETURN status`,
    { userId, tagId: tagId.toLowerCase() }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  return { deleted: rows[0].status === "ok" }
}
