import { rows, type GraphTx } from "@/lib/graph/tx"
import { fail, ok } from "./shared"

/**
 * Shared pieces of the `social_*` ports (final SQL definitions in
 * `20260907144600_social_list_reads.sql`, identities from
 * `20260908210000_unify_display_name.sql`).
 *
 * Graph model used here (see docs/neo4j-graph-model.md):
 * - accepted friendship: `(low)-[:FRIENDS_WITH {request_id, requested_by, version, created_at, accepted_at}]->(high)`,
 *   matched without direction;
 * - pending request: `(requester)-[:REQUESTED {request_id, version, created_at}]->(target)`;
 * - block: `(blocker)-[:BLOCKS {created_at}]->(blocked)`;
 * - notifications: `(:Notification)-[:TO]->(recipient)`, `(:Notification)-[:FROM]->(actor)`.
 *
 * Owned by this unit only (no shared model exists for them):
 * - `(:User)-[:HAS_RATE_LIMIT]->(:SocialRateLimit {actor_id, scope, window_start, count, expires_at})`,
 *   one node per row of `sharing_private.social_rate_limits`;
 * - `(:User)-[:HAS_SOCIAL_RECEIPT]->(:SocialReceipt {actor_id, idempotency_key, target_id, created_at})`,
 *   one node per row of `sharing_private.social_request_receipts`.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const INT64_MAX = BigInt("9223372036854775807")
const INT64_MIN = BigInt("-9223372036854775808")

/** What PostgREST reports when an argument does not cast to its SQL type (before the function body runs). */
export class InvalidInputSyntaxError extends Error {
  constructor(
    type: string,
    value: unknown,
    readonly code = "22P02"
  ) {
    super(`invalid input syntax for type ${type}: "${String(value)}"`)
    this.name = "InvalidInputSyntaxError"
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value)
}

/** A `uuid` argument: null stays null, anything else must cast. Lower-cased like Postgres prints it. */
export function uuidArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (!isUuid(value)) throw new InvalidInputSyntaxError("uuid", value)
  return value.toLowerCase()
}

/** A `bigint` argument as its canonical decimal string, or null. */
export function bigintArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  let parsed: bigint
  if (typeof value === "number" && Number.isSafeInteger(value)) parsed = BigInt(value)
  else if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) parsed = BigInt(value.trim())
  else throw new InvalidInputSyntaxError("bigint", value)
  if (parsed > INT64_MAX || parsed < INT64_MIN) throw new InvalidInputSyntaxError("bigint", value)
  return parsed.toString()
}

/** A `text` argument: PostgREST hands scalars over as their text form. */
export function textArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === "string" ? value : String(value)
}

/**
 * Postgres `now()`: one instant for the whole transaction, microsecond
 * precision. Neo4j's default zone (`Z`) keeps it equal to the offset-style
 * datetimes the importer writes; a named zone (`'UTC'`) would not compare equal.
 */
export const NOW = "datetime.truncate('microsecond', datetime.transaction())"

/** `sharing_private.owner_is_publishable` for a bound `User` variable (false for null). */
export function publishable(user: string): string {
  return `(${user} IS NOT NULL AND NOT coalesce(${user}.is_sandbox, false) AND ${user}.public_access_disabled_at IS NULL)`
}

/** `sharing_private.pair_is_blocked` for two bound `User` variables. */
export function blockedBetween(a: string, b: string): string {
  return `EXISTS { (${a})-[:BLOCKS]-(${b}) }`
}

/** `btrim` in SQL removes spaces only, not other whitespace. */
export function trimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "")
}

/** `sharing_private.display_nickname`: the account name, or `Collector-<last 8 of the id>`. */
export function displayNickname(userId: string, name: unknown): string {
  const trimmed = typeof name === "string" ? trimSpaces(name) : ""
  return trimmed !== "" ? trimmed : `Collector-${userId.slice(-8)}`
}

/** The same nickname inside Cypher, for the friends search. */
export function displayNicknameCypher(user: string): string {
  return `CASE WHEN btrim(coalesce(${user}.name, ''), ' ') = '' THEN 'Collector-' + right(${user}.id, 8) ELSE btrim(${user}.name, ' ') END`
}

/** `sharing_private.public_identity`. */
export function publicIdentity(userId: string, name: unknown): { id: string; nickname: string; avatar: null } {
  return { id: userId, nickname: displayNickname(userId, name), avatar: null }
}

/**
 * `sharing_private.lock_accounts`: take the write lock on each existing
 * account, in id order, in one statement. Unlike `lockOwners`, a missing user
 * is not an error: the SQL functions lock first and report a missing user
 * with their own envelope afterwards.
 */
export async function lockAccounts(tx: GraphTx, ...userIds: string[]): Promise<void> {
  const ids = Array.from(new Set(userIds)).sort()
  await rows(
    tx,
    `UNWIND $ids AS lockId
     OPTIONAL MATCH (u:User {id: lockId})
     SET u.lock_nonce = randomUUID()
     RETURN count(u) AS locked`,
    { ids }
  )
}

/** `sharing_private.revision_payload`. */
export async function revisionPayload(tx: GraphTx, userId: string): Promise<{ revision: string } | null> {
  const [row] = await rows(
    tx,
    "MATCH (u:User {id: $id}) RETURN toString(coalesce(u.sharing_revision, 0)) AS revision",
    { id: userId }
  )
  return row ? { revision: row.revision as string } : null
}

export type SocialOperation = "send_request" | "accept" | "decline" | "cancel" | "unfriend" | "block" | "unblock"
const OPERATIONS: readonly string[] = ["send_request", "accept", "decline", "cancel", "unfriend", "block", "unblock"]

interface PairState {
  status: "pending" | "accepted"
  request_id: string
  requested_by: string
  version: string
}

const STATE = `
OPTIONAL MATCH (a:User {id: $actorId})
OPTIONAL MATCH (t:User {id: $targetId})
WITH a, t, ${NOW} AS now
WITH a, t, now, datetime.truncate('minute', now) AS minuteStart, datetime.truncate('day', now) AS dayStart
RETURN
  ${publishable("a")} AS actorPublishable,
  t IS NOT NULL AS targetExists,
  ${publishable("t")} AS targetPublishable,
  CASE WHEN a IS NULL OR t IS NULL THEN false ELSE ${blockedBetween("a", "t")} END AS blocked,
  COLLECT {
    MATCH (a)-[f:FRIENDS_WITH]-(t)
    RETURN {status: 'accepted', request_id: f.request_id, requested_by: f.requested_by, version: toString(f.version)} AS pair
    UNION
    MATCH (a)-[r:REQUESTED]-(t)
    RETURN {status: 'pending', request_id: r.request_id, requested_by: startNode(r).id, version: toString(r.version)} AS pair
  } AS pairs,
  COLLECT {
    MATCH (a)-[:HAS_RATE_LIMIT]->(rl:SocialRateLimit)
    WHERE rl.scope = 'pair:' + $targetId AND rl.expires_at > now
    RETURN rl.expires_at ORDER BY rl.expires_at DESC LIMIT 1
  }[0] AS cooldown,
  coalesce(COLLECT {
    MATCH (a)-[:HAS_RATE_LIMIT]->(rl:SocialRateLimit {scope: 'minute'})
    WHERE rl.window_start = minuteStart
    RETURN max(rl.count)
  }[0], 0) AS minuteCount,
  coalesce(COLLECT {
    MATCH (a)-[:HAS_RATE_LIMIT]->(rl:SocialRateLimit {scope: 'day'})
    WHERE rl.window_start = dayStart
    RETURN max(rl.count)
  }[0], 0) AS dayCount,
  now, minuteStart, dayStart`

const BLOCK = `
MATCH (a:User {id: $actorId}), (t:User {id: $targetId})
WITH a, t, ${NOW} AS now
MERGE (a)-[b:BLOCKS]->(t) ON CREATE SET b.created_at = now
WITH a, t, now
CALL (a, t) {
  MATCH (a)-[r:FRIENDS_WITH|REQUESTED]-(t)
  DELETE r
}
CALL (a, t, now) {
  MATCH (a)<-[:TO]-(n:Notification)-[:FROM]->(t)
  SET n.resolved_at = coalesce(n.resolved_at, now)
}
CALL (a, t, now) {
  MATCH (t)<-[:TO]-(n:Notification)-[:FROM]->(a)
  SET n.resolved_at = coalesce(n.resolved_at, now)
}
RETURN true AS done`

const UNBLOCK = `
MATCH (a:User {id: $actorId})-[b:BLOCKS]->(t:User {id: $targetId})
DELETE b`

const SEND = `
MATCH (a:User {id: $actorId}), (t:User {id: $targetId})
WITH a, t, ${NOW} AS now, randomUUID() AS requestId
WITH a, t, now, requestId, datetime.truncate('minute', now) AS minuteStart, datetime.truncate('day', now) AS dayStart
CREATE (a)-[:REQUESTED {request_id: requestId, version: 1, created_at: now}]->(t)
CREATE (n:Notification {id: randomUUID(), recipient_id: t.id, actor_id: a.id, kind: 'request', event_id: requestId, created_at: now})
CREATE (n)-[:TO]->(t)
CREATE (n)-[:FROM]->(a)
MERGE (a)-[:HAS_RATE_LIMIT]->(m:SocialRateLimit {actor_id: a.id, scope: 'minute', window_start: minuteStart})
  ON CREATE SET m.count = 1, m.expires_at = minuteStart + duration('PT1M')
  ON MATCH SET m.count = m.count + 1
MERGE (a)-[:HAS_RATE_LIMIT]->(d:SocialRateLimit {actor_id: a.id, scope: 'day', window_start: dayStart})
  ON CREATE SET d.count = 1, d.expires_at = dayStart + duration('P1D')
  ON MATCH SET d.count = d.count + 1
RETURN requestId`

/** accept / decline / cancel on the pending request between the two users. */
const RESOLVE_REQUEST = `
MATCH (a:User {id: $actorId})-[r:REQUESTED]-(t:User {id: $targetId})
WITH a, t, r, startNode(r) AS requester, ${NOW} AS now
CALL (a, t, r, now) {
  UNWIND [a, t] AS x
  MATCH (x)<-[:TO]-(n:Notification {kind: 'request'})
  WHERE n.event_id = r.request_id
  SET n.resolved_at = coalesce(n.resolved_at, now)
}
WITH a, t, r, requester, now,
  r.request_id AS requestId, r.version AS version, r.created_at AS createdAt,
  CASE WHEN a.id < t.id THEN a ELSE t END AS low,
  CASE WHEN a.id < t.id THEN t ELSE a END AS high
DELETE r
WITH a, requester, now, requestId, version, createdAt, low, high
CALL (a, requester, now, requestId, version, createdAt, low, high) {
  WITH a, requester, now, requestId, version, createdAt, low, high
  WHERE $accept
  CREATE (low)-[:FRIENDS_WITH {request_id: requestId, requested_by: requester.id, version: version + 1,
                               created_at: createdAt, accepted_at: now}]->(high)
  WITH a, requester, now, requestId
  WHERE NOT EXISTS {
    MATCH (requester)<-[:TO]-(existing:Notification {kind: 'acceptance'})
    WHERE existing.event_id = requestId
  }
  CREATE (n:Notification {id: randomUUID(), recipient_id: requester.id, actor_id: a.id, kind: 'acceptance',
                          event_id: requestId, created_at: now})
  CREATE (n)-[:TO]->(requester)
  CREATE (n)-[:FROM]->(a)
}
RETURN requestId`

const UNFRIEND = `
MATCH (a:User {id: $actorId})-[f:FRIENDS_WITH]-(t:User {id: $targetId})
DELETE f`

/**
 * The tail every successful operation shares: the 24-hour pair cooldown on
 * both ends after decline, cancel or unfriend, then the revision bump on both
 * accounts. Returns the actor's new revision.
 */
const FINISH = `
MATCH (a:User {id: $actorId}), (t:User {id: $targetId})
WITH a, t, ${NOW} AS now
WITH a, t, now, datetime.truncate('day', now) AS dayStart
CALL (a, t, now, dayStart) {
  WITH a, t, now, dayStart
  WHERE $cooldown
  MERGE (a)-[:HAS_RATE_LIMIT]->(x:SocialRateLimit {actor_id: a.id, scope: 'pair:' + t.id, window_start: dayStart})
    ON CREATE SET x.count = 1, x.expires_at = now + duration('PT24H')
    ON MATCH SET x.expires_at = now + duration('PT24H')
  MERGE (t)-[:HAS_RATE_LIMIT]->(y:SocialRateLimit {actor_id: t.id, scope: 'pair:' + a.id, window_start: dayStart})
    ON CREATE SET y.count = 1, y.expires_at = now + duration('PT24H')
    ON MATCH SET y.expires_at = now + duration('PT24H')
}
SET a.sharing_revision = coalesce(a.sharing_revision, 0) + 1,
    t.sharing_revision = coalesce(t.sharing_revision, 0) + 1
RETURN toString(a.sharing_revision) AS revision`

/** Microseconds since the epoch: exact for any date in range of a double (about 285 years either side). */
function epochMicros(value: unknown): number {
  const parts = value as {
    year: number
    month: number
    day: number
    hour: number
    minute: number
    second: number
    nanosecond: number
    timeZoneOffsetSeconds?: number
  }
  const millis =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    (parts.timeZoneOffsetSeconds ?? 0) * 1000
  return millis * 1000 + Math.floor(parts.nanosecond / 1000)
}

/** `retryAfterSeconds` as the SQL computes it: the latest of the blocking windows, at least one second. */
function retryAfterSeconds(state: Record<string, unknown>, minuteCount: number, dayCount: number): number {
  const now = epochMicros(state.now)
  const candidates = [state.cooldown ? epochMicros(state.cooldown) : now]
  candidates.push(minuteCount >= 10 ? epochMicros(state.minuteStart) + 60 * 1_000_000 : now)
  candidates.push(dayCount >= 50 ? epochMicros(state.dayStart) + 86_400 * 1_000_000 : now)
  const latest = Math.max.apply(null, candidates)
  return Math.max(1, Math.ceil((latest - now) / 1_000_000))
}

/**
 * `public.social_mutate` inside a write transaction. Checks run in the SQL
 * order and every refusal returns before anything is written.
 */
export async function socialMutate(
  tx: GraphTx,
  actorId: string | null,
  targetId: string | null,
  operation: string | null,
  expectedRequestId: string | null,
  expectedVersion: string | null
): Promise<unknown> {
  if (actorId === null) return fail("authentication_required", 401)
  if (targetId === null || actorId === targetId || operation === null || !OPERATIONS.includes(operation)) {
    return fail("invalid_input", 400)
  }
  await lockAccounts(tx, actorId, targetId)
  const [state] = await rows(tx, STATE, { actorId, targetId })
  if (state.actorPublishable !== true) return fail("mutation_forbidden", 403)
  if (state.targetExists !== true) return fail("not_found", 404)
  const pair = ((state.pairs as PairState[] | null) ?? [])[0] ?? null
  const params = { actorId, targetId }

  if (operation === "block") {
    await rows(tx, BLOCK, params)
  } else if (operation === "unblock") {
    await rows(tx, UNBLOCK, params)
  } else {
    if (state.targetPublishable !== true || state.blocked === true) return fail("not_found", 404)
    if (operation === "send_request") {
      if (pair !== null) return ok(await revisionPayload(tx, actorId))
      const minuteCount = Number(state.minuteCount ?? 0)
      const dayCount = Number(state.dayCount ?? 0)
      const cooling = state.cooldown !== null && state.cooldown !== undefined
      if (cooling || minuteCount >= 10 || dayCount >= 50) {
        return fail("rate_limited", 429, { retryAfterSeconds: retryAfterSeconds(state, minuteCount, dayCount) })
      }
      await rows(tx, SEND, params)
    } else if (operation === "accept" || operation === "decline" || operation === "cancel") {
      if (
        pair === null ||
        pair.status !== "pending" ||
        expectedRequestId !== pair.request_id ||
        expectedVersion !== pair.version ||
        ((operation === "accept" || operation === "decline") && pair.requested_by === actorId) ||
        (operation === "cancel" && pair.requested_by !== actorId)
      ) {
        return fail("stale_request", 409)
      }
      await rows(tx, RESOLVE_REQUEST, { ...params, accept: operation === "accept" })
    } else if (operation === "unfriend") {
      if (pair === null || pair.status !== "accepted") return fail("stale_request", 409)
      await rows(tx, UNFRIEND, params)
    }
  }
  const cooldown = operation === "decline" || operation === "cancel" || operation === "unfriend"
  const [finished] = await rows(tx, FINISH, { ...params, cooldown })
  return ok({ revision: finished.revision as string })
}
