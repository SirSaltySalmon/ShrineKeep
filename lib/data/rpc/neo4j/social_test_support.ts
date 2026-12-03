import { pgTimestamp } from "@/lib/graph/mappers"
import { readRows, writeRows } from "@/lib/graph/tx"
import type { ParityWorld } from "@/lib/graph/testing/world"
import { callGraphRpc } from "@/lib/data/rpc"

/**
 * Helpers for the `social_*` differential tests: run the same call against the
 * real SQL function and the graph handler, and read the social state of a
 * world's users out of both stores in one comparable shape.
 */

export type Store = "sql" | "graph"

export async function callBoth(world: ParityWorld, name: string, args: Record<string, unknown>) {
  const sql = await world.service.rpc(name, args)
  const graph = await callGraphRpc(name, args)
  return { sql, graph }
}

export async function call(world: ParityWorld, store: Store, name: string, args: Record<string, unknown>) {
  return store === "sql" ? world.service.rpc(name, args) : callGraphRpc(name, args)
}

/** The pending request between two users in one store, as the SQL and graph hold it. */
export async function pendingRequest(
  world: ParityWorld,
  store: Store,
  a: string,
  b: string
): Promise<{ requestId: string; version: string } | null> {
  if (store === "sql") {
    const result = await world.pg.query(
      `SELECT request_id::text AS request_id, version::text AS version FROM public.social_friendships
       WHERE user_low = least($1::uuid, $2::uuid) AND user_high = greatest($1::uuid, $2::uuid) AND status = 'pending'`,
      [a, b]
    )
    return result.rows[0] ? { requestId: result.rows[0].request_id, version: result.rows[0].version } : null
  }
  const [row] = await readRows(
    "MATCH (:User {id: $a})-[r:REQUESTED]-(:User {id: $b}) RETURN r.request_id AS requestId, toString(r.version) AS version",
    { a, b }
  )
  return row ? { requestId: row.requestId as string, version: row.version as string } : null
}

/** The accepted friendship's request id and version in one store. */
export async function friendship(
  world: ParityWorld,
  store: Store,
  a: string,
  b: string
): Promise<{ requestId: string; version: string } | null> {
  if (store === "sql") {
    const result = await world.pg.query(
      `SELECT request_id::text AS request_id, version::text AS version FROM public.social_friendships
       WHERE user_low = least($1::uuid, $2::uuid) AND user_high = greatest($1::uuid, $2::uuid) AND status = 'accepted'`,
      [a, b]
    )
    return result.rows[0] ? { requestId: result.rows[0].request_id, version: result.rows[0].version } : null
  }
  const [row] = await readRows(
    "MATCH (:User {id: $a})-[f:FRIENDS_WITH]-(:User {id: $b}) RETURN f.request_id AS requestId, toString(f.version) AS version",
    { a, b }
  )
  return row ? { requestId: row.requestId as string, version: row.version as string } : null
}

type Labels = Record<string, string>

export function userLabels(world: ParityWorld): Labels {
  const labels: Labels = {}
  world.users.forEach((user, index) => {
    labels[user.id] = `U${index}`
  })
  return labels
}

function label(labels: Labels, id: string): string {
  if (labels[id]) return labels[id]
  if (id.startsWith("pair:")) return `pair:${labels[id.slice(5)] ?? "?"}`
  return /^[0-9a-f-]{36}$/i.test(id) ? "?" : id
}

function sortBy<T>(values: T[]): T[] {
  return values.sort((a, b) => {
    const left = JSON.stringify(a)
    const right = JSON.stringify(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
}

interface RawState {
  friendships: {
    low: string
    high: string
    requested_by: string
    status: string
    request_id: string
    version: string
    created_at: string
    accepted_at: string | null
  }[]
  blocks: { blocker: string; blocked: string }[]
  notifications: {
    recipient: string
    actor: string
    kind: string
    event_id: string
    created_at: string
    read: boolean
    resolved: boolean
  }[]
  limits: { actor: string; scope: string; count: number; window_start: string; expires_at: string }[]
  receipts: { actor: string; key: string; target: string }[]
  revisions: Record<string, string>
}

async function rawSql(world: ParityWorld, ids: string[]): Promise<RawState> {
  const db = world.pg
  const friendships = await db.query(
    `SELECT user_low::text AS low, user_high::text AS high, requested_by::text AS requested_by, status,
       request_id::text AS request_id, version::text AS version,
       to_jsonb(created_at)#>>'{}' AS created_at, to_jsonb(accepted_at)#>>'{}' AS accepted_at
     FROM public.social_friendships WHERE user_low = ANY($1::uuid[]) OR user_high = ANY($1::uuid[])`,
    [ids]
  )
  const blocks = await db.query(
    "SELECT blocker_id::text AS blocker, blocked_id::text AS blocked FROM public.user_blocks WHERE blocker_id = ANY($1::uuid[]) OR blocked_id = ANY($1::uuid[])",
    [ids]
  )
  const notifications = await db.query(
    `SELECT recipient_id::text AS recipient, actor_id::text AS actor, kind, event_id::text AS event_id,
       to_jsonb(created_at)#>>'{}' AS created_at, read_at IS NOT NULL AS read, resolved_at IS NOT NULL AS resolved
     FROM public.social_notifications WHERE recipient_id = ANY($1::uuid[]) OR actor_id = ANY($1::uuid[])`,
    [ids]
  )
  const limits = await db.query(
    `SELECT actor_id::text AS actor, scope, count, to_jsonb(window_start)#>>'{}' AS window_start, to_jsonb(expires_at)#>>'{}' AS expires_at
     FROM sharing_private.social_rate_limits WHERE actor_id = ANY($1::uuid[])`,
    [ids]
  )
  const receipts = await db.query(
    "SELECT actor_id::text AS actor, idempotency_key::text AS key, target_id::text AS target FROM sharing_private.social_request_receipts WHERE actor_id = ANY($1::uuid[])",
    [ids]
  )
  const users = await db.query(
    "SELECT id::text AS id, sharing_revision::text AS revision FROM public.users WHERE id = ANY($1::uuid[])",
    [ids]
  )
  const revisions: Record<string, string> = {}
  for (const row of users.rows) revisions[row.id] = row.revision
  return {
    friendships: friendships.rows,
    blocks: blocks.rows,
    notifications: notifications.rows,
    limits: limits.rows,
    receipts: receipts.rows,
    revisions,
  }
}

async function rawGraph(ids: string[]): Promise<RawState> {
  const friendships = await readRows(
    `MATCH (a:User)-[f:FRIENDS_WITH]->(b:User) WHERE a.id IN $ids OR b.id IN $ids
     RETURN a.id AS low, b.id AS high, f.requested_by AS requested_by, 'accepted' AS status, f.request_id AS request_id,
       toString(f.version) AS version, f.created_at AS created_at, f.accepted_at AS accepted_at
     UNION ALL
     MATCH (a:User)-[r:REQUESTED]->(b:User) WHERE a.id IN $ids OR b.id IN $ids
     RETURN CASE WHEN a.id < b.id THEN a.id ELSE b.id END AS low, CASE WHEN a.id < b.id THEN b.id ELSE a.id END AS high,
       a.id AS requested_by, 'pending' AS status, r.request_id AS request_id, toString(r.version) AS version,
       r.created_at AS created_at, null AS accepted_at`,
    { ids }
  )
  const blocks = await readRows(
    "MATCH (a:User)-[:BLOCKS]->(b:User) WHERE a.id IN $ids OR b.id IN $ids RETURN a.id AS blocker, b.id AS blocked",
    { ids }
  )
  const notifications = await readRows(
    `MATCH (r:User)<-[:TO]-(n:Notification)-[:FROM]->(a:User) WHERE r.id IN $ids OR a.id IN $ids
     RETURN r.id AS recipient, a.id AS actor, n.kind AS kind, n.event_id AS event_id, n.created_at AS created_at,
       n.read_at IS NOT NULL AS read, n.resolved_at IS NOT NULL AS resolved,
       n.recipient_id = r.id AND n.actor_id = a.id AS consistent`,
    { ids }
  )
  for (const row of notifications)
    if (row.consistent !== true) throw new Error("notification properties disagree with TO/FROM")
  const limits = await readRows(
    `MATCH (u:User)-[:HAS_RATE_LIMIT]->(l:SocialRateLimit) WHERE u.id IN $ids
     RETURN l.actor_id AS actor, l.scope AS scope, l.count AS count, l.window_start AS window_start, l.expires_at AS expires_at, u.id = l.actor_id AS consistent`,
    { ids }
  )
  for (const row of limits) if (row.consistent !== true) throw new Error("rate limit linked to the wrong user")
  const receipts = await readRows(
    "MATCH (u:User)-[:HAS_SOCIAL_RECEIPT]->(r:SocialReceipt) WHERE u.id IN $ids RETURN u.id AS actor, r.idempotency_key AS key, r.target_id AS target",
    { ids }
  )
  const users = await readRows(
    "MATCH (u:User) WHERE u.id IN $ids RETURN u.id AS id, toString(u.sharing_revision) AS revision",
    { ids }
  )
  const revisions: Record<string, string> = {}
  for (const row of users) revisions[row.id as string] = row.revision as string
  const ts = (value: unknown) => pgTimestamp(value)
  return {
    friendships: friendships.map((row) => ({
      low: row.low as string,
      high: row.high as string,
      requested_by: row.requested_by as string,
      status: row.status as string,
      request_id: row.request_id as string,
      version: row.version as string,
      created_at: ts(row.created_at) as string,
      accepted_at: ts(row.accepted_at),
    })),
    blocks: blocks.map((row) => ({ blocker: row.blocker as string, blocked: row.blocked as string })),
    notifications: notifications.map((row) => ({
      recipient: row.recipient as string,
      actor: row.actor as string,
      kind: row.kind as string,
      event_id: row.event_id as string,
      created_at: ts(row.created_at) as string,
      read: row.read as boolean,
      resolved: row.resolved as boolean,
    })),
    limits: limits.map((row) => ({
      actor: row.actor as string,
      scope: row.scope as string,
      count: Number(row.count),
      window_start: ts(row.window_start) as string,
      expires_at: ts(row.expires_at) as string,
    })),
    receipts: receipts.map((row) => ({
      actor: row.actor as string,
      key: row.key as string,
      target: row.target as string,
    })),
    revisions,
  }
}

/**
 * The social state of the world's users with generated ids and clock values
 * replaced: users by `U<n>`, request and event ids by the pair and the order
 * the pair's events were created, timestamps by whether they are set.
 * `revisions` stay absolute: both stores start from the same synced values.
 */
export async function socialState(world: ParityWorld, store: Store) {
  const ids = world.users.map((user) => user.id)
  const raw = store === "sql" ? await rawSql(world, ids) : await rawGraph(ids)
  const labels = userLabels(world)
  // Events (request ids) in creation order per pair, from friendships and notifications together.
  const events: { id: string; pair: string; at: string }[] = []
  const pairOf = (a: string, b: string) => [label(labels, a), label(labels, b)].sort().join("-")
  for (const row of raw.friendships)
    events.push({ id: row.request_id, pair: pairOf(row.low, row.high), at: row.created_at })
  for (const row of raw.notifications)
    if (row.kind === "request")
      events.push({ id: row.event_id, pair: pairOf(row.recipient, row.actor), at: row.created_at })
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  const eventLabels: Labels = {}
  const perPair: Record<string, number> = {}
  for (const event of events) {
    if (eventLabels[event.id]) continue
    perPair[event.pair] = (perPair[event.pair] ?? 0) + 1
    eventLabels[event.id] = `${event.pair}#${perPair[event.pair]}`
  }
  const event = (id: string) => eventLabels[id] ?? "unknown-event"
  const revisions: Record<string, string> = {}
  for (const id of Object.keys(raw.revisions)) revisions[label(labels, id)] = raw.revisions[id]
  return {
    friendships: sortBy(
      raw.friendships.map((row) => ({
        low: label(labels, row.low),
        high: label(labels, row.high),
        lowIsLower: row.low < row.high,
        requested_by: label(labels, row.requested_by),
        status: row.status,
        event: event(row.request_id),
        version: row.version,
        accepted: row.accepted_at !== null,
      }))
    ),
    blocks: sortBy(
      raw.blocks.map((row) => ({ blocker: label(labels, row.blocker), blocked: label(labels, row.blocked) }))
    ),
    notifications: sortBy(
      raw.notifications.map((row) => ({
        recipient: label(labels, row.recipient),
        actor: label(labels, row.actor),
        kind: row.kind,
        event: event(row.event_id),
        read: row.read,
        resolved: row.resolved,
      }))
    ),
    limits: sortBy(
      raw.limits.map((row) => ({ actor: label(labels, row.actor), scope: label(labels, row.scope), count: row.count }))
    ),
    receipts: sortBy(
      raw.receipts.map((row) => ({ actor: label(labels, row.actor), key: row.key, target: label(labels, row.target) }))
    ),
    revisions,
  }
}

/** Remove the nodes only this unit creates; `world.cleanup()` removes everything else. */
export async function cleanupSocialNodes(world: ParityWorld): Promise<void> {
  const ids = world.users.map((user) => user.id)
  await writeRows("MATCH (n:SocialRateLimit|SocialReceipt) WHERE n.actor_id IN $ids DETACH DELETE n", { ids })
}

/**
 * Seed a rate-limit row on both stores. `window` picks the SQL window for the
 * current instant; the next window is seeded too, so a call that crosses a
 * minute or day boundary still sees the limit.
 */
export async function seedRateLimit(
  world: ParityWorld,
  actorId: string,
  scope: "minute" | "day",
  count: number
): Promise<void> {
  const unit = scope === "minute" ? "minute" : "day"
  const step = scope === "minute" ? "1 minute" : "1 day"
  for (const offset of [0, 1]) {
    await world.pg.query(
      `INSERT INTO sharing_private.social_rate_limits (actor_id, scope, window_start, count, expires_at)
       SELECT $1::uuid, $2, w, $3, w + $4::interval
       FROM (SELECT date_trunc($5, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + $6 * $4::interval AS w) s
       ON CONFLICT ON CONSTRAINT social_rate_limits_pkey DO UPDATE SET count = excluded.count`,
      [actorId, scope, count, step, unit, offset]
    )
    await writeRows(
      `MATCH (u:User {id: $actorId})
       WITH u, datetime.truncate($unit, datetime.truncate('microsecond', datetime())) + duration({minutes: $minutes, days: $days}) AS w
       MERGE (u)-[:HAS_RATE_LIMIT]->(l:SocialRateLimit {actor_id: u.id, scope: $scope, window_start: w})
       SET l.count = $count, l.expires_at = w + duration({minutes: $stepMinutes, days: $stepDays})`,
      {
        actorId,
        scope,
        count,
        unit,
        minutes: scope === "minute" ? offset : 0,
        days: scope === "day" ? offset : 0,
        stepMinutes: scope === "minute" ? 1 : 0,
        stepDays: scope === "day" ? 1 : 0,
      }
    )
  }
}

/** Seed a pair cooldown (`pair:<target>` for `actorId`) that expires in `seconds` on both stores. */
export async function seedCooldown(
  world: ParityWorld,
  actorId: string,
  targetId: string,
  seconds: number
): Promise<void> {
  await world.pg.query(
    `INSERT INTO sharing_private.social_rate_limits (actor_id, scope, window_start, count, expires_at)
     VALUES ($1::uuid, 'pair:' || $2, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1, now() + make_interval(secs => $3))
     ON CONFLICT ON CONSTRAINT social_rate_limits_pkey DO UPDATE SET expires_at = excluded.expires_at`,
    [actorId, targetId, seconds]
  )
  await writeRows(
    `MATCH (u:User {id: $actorId})
     WITH u, datetime.truncate('microsecond', datetime()) AS now
     MERGE (u)-[:HAS_RATE_LIMIT]->(l:SocialRateLimit {actor_id: u.id, scope: 'pair:' + $targetId, window_start: datetime.truncate('day', now)})
     SET l.count = 1, l.expires_at = now + duration({seconds: $seconds})`,
    { actorId, targetId, seconds }
  )
}
