import type { SupabaseClient } from "@supabase/supabase-js"
import { defineScenario, type BenchContext, type Scenario } from "../lib/scenario"

/**
 * Read-only social-graph scenarios: the friends list, incoming requests, pair
 * checks, and two forward-looking graph questions the app does not ask today.
 *
 * Seed shape (bench/seed/generate.ts): the focus user is friends with every
 * friend user; each friend is also friends with ~8 other friends (a ring with
 * steps of 3, 6, 9, 12); strangers 0-2 have pending requests to the focus user,
 * the focus user blocks stranger 3, stranger 4 blocks the focus user, stranger 5
 * is unrelated.
 */

/** The SQL functions answer `{ ok, data | error }`. Anything but ok is a failure of the contender, not an answer. */
export async function callEnvelope(
  service: SupabaseClient,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { data, error } = await service.rpc(name, args)
  if (error) throw new Error(`${name}: ${error.message}`)
  const envelope = data as { ok?: boolean; data?: Record<string, unknown>; error?: { code?: string } } | null
  if (!envelope || envelope.ok !== true || !envelope.data)
    throw new Error(`${name}: ${envelope?.error?.code ?? "no data"}`)
  return envelope.data
}

/** The nickname `sharing_private.public_identity` shows for a user. */
export const NICKNAME_SQL = (alias: string, idColumn: string) =>
  `coalesce(nullif(btrim(${alias}.name), ''), 'Collector-' || right(${idColumn}::text, 8))`
export const NICKNAME_CYPHER = (alias: string) =>
  // btrim(x, ' ') strips spaces only, as Postgres btrim(text) does; trim() would also strip tabs and newlines.
  `coalesce(CASE WHEN btrim(coalesce(${alias}.name, ''), ' ') = '' THEN null ELSE btrim(${alias}.name, ' ') END, 'Collector-' + right(${alias}.id, 8))`

/** A user's profile may be shown: not a sandbox, public access not disabled (`owner_is_publishable`). */
export const PUBLISHABLE_CYPHER = (alias: string) =>
  `(coalesce(${alias}.is_sandbox, false) = false AND ${alias}.public_access_disabled_at IS NULL)`

const PAGE = 21

// ---------------------------------------------------------------- friends list

interface FriendRow {
  id: string
  nickname: string
}

interface AfterKey {
  value: string
  id: string
}

const FRIENDS_SQL = `
  SELECT fr.friend_id AS id, ${NICKNAME_SQL("u", "fr.friend_id")} AS nickname
  FROM (
    SELECT f.user_high AS friend_id, f.accepted_at FROM public.social_friendships f WHERE f.status = 'accepted' AND f.user_low = $1
    UNION ALL
    SELECT f.user_low, f.accepted_at FROM public.social_friendships f WHERE f.status = 'accepted' AND f.user_high = $1
  ) fr
  JOIN public.users u ON u.id = fr.friend_id AND NOT u.is_sandbox AND u.public_access_disabled_at IS NULL
  WHERE NOT EXISTS (SELECT 1 FROM public.user_blocks b
      WHERE (b.blocker_id = $1 AND b.blocked_id = fr.friend_id) OR (b.blocker_id = fr.friend_id AND b.blocked_id = $1))
    AND ($2::timestamptz IS NULL OR (fr.accepted_at, fr.friend_id) < ($2::timestamptz, $3::uuid))
  ORDER BY fr.accepted_at DESC, fr.friend_id DESC
  LIMIT ${PAGE}`

const FRIENDS_CYPHER = `
  MATCH (me:User {id: $userId})-[f:FRIENDS_WITH]-(friend:User)
  WHERE ${PUBLISHABLE_CYPHER("friend")}
    AND NOT EXISTS { (me)-[:BLOCKS]-(friend) }
    AND ($afterAt IS NULL OR f.accepted_at < datetime($afterAt) OR (f.accepted_at = datetime($afterAt) AND friend.id < $afterId))
  RETURN friend.id AS id, ${NICKNAME_CYPHER("friend")} AS nickname
  ORDER BY f.accepted_at DESC, friend.id DESC
  LIMIT ${PAGE}`

function friendRowsFromEnvelope(data: Record<string, unknown>): FriendRow[] {
  const rows = data.rows as { item: { profile: { id: string; nickname: string } } }[]
  return rows.map((row) => ({ id: row.item.profile.id, nickname: row.item.profile.nickname }))
}

async function appFriendsHead(ctx: BenchContext) {
  return callEnvelope(ctx.service, "social_read_page", {
    p_actor_id: ctx.focusUserId,
    p_surface: "friends",
    p_direction: null,
    p_query: null,
    p_after_key: null,
    p_expected_revision: null,
  })
}

const friendsFirstPage = defineScenario<null, FriendRow[]>({
  name: "social-friends-first-page",
  title: "First page of the focus user's friends list (21-row keyset page, newest first)",
  notes:
    "App path: lib/social/server/read-core.ts calls social_read_page (surface friends) once through PostgREST as service_role; " +
    "the function builds a JSON envelope with public_identity per friend. sql: the same keyset query written directly. " +
    "Compared on friend ids in order and nicknames.",
  async setup() {
    return null
  },
  contenders: {
    async app(ctx) {
      return friendRowsFromEnvelope(await appFriendsHead(ctx))
    },
    async sql(ctx) {
      return ctx.sql<FriendRow>(FRIENDS_SQL, [ctx.focusUserId, null, null])
    },
    async cypher(ctx) {
      const rows = await ctx.cypher(FRIENDS_CYPHER, { userId: ctx.focusUserId, afterAt: null, afterId: null })
      return rows.map((row) => ({ id: row.id as string, nickname: row.nickname as string }))
    },
  },
  normalize: (rows) => rows.map((row) => [row.id, row.nickname]),
})

const friendsLaterPage = defineScenario<{ after: AfterKey; revision: string }, FriendRow[]>({
  name: "social-friends-later-page",
  title: "A later page of the friends list (keyset cursor after the 20th friend, or mid-list when there are fewer)",
  notes:
    "App path: read-core.ts calls social_read_page twice for a cursor page: once without a cursor for the revision, " +
    "then with p_after_key and p_expected_revision. Both calls are timed for app. At scale s there are only 20 friends, " +
    "so the cursor sits after the 10th.",
  async setup(ctx) {
    const head = await appFriendsHead(ctx)
    const rows = head.rows as { key: AfterKey }[]
    // After the 20th row (the true second page) when a 21st row says more exist, else mid-list.
    const index = rows.length > 20 ? 19 : Math.floor(rows.length / 2) - 1
    if (index < 0) throw new Error("focus user has too few friends for a second page")
    return { after: rows[index].key, revision: head.revision as string }
  },
  contenders: {
    async app(ctx, { after }) {
      const head = await appFriendsHead(ctx)
      const page = await callEnvelope(ctx.service, "social_read_page", {
        p_actor_id: ctx.focusUserId,
        p_surface: "friends",
        p_direction: null,
        p_query: null,
        p_after_key: after,
        p_expected_revision: head.revision,
      })
      return friendRowsFromEnvelope(page)
    },
    async sql(ctx, { after }) {
      return ctx.sql<FriendRow>(FRIENDS_SQL, [ctx.focusUserId, after.value, after.id])
    },
    async cypher(ctx, { after }) {
      const rows = await ctx.cypher(FRIENDS_CYPHER, {
        userId: ctx.focusUserId,
        afterAt: after.value,
        afterId: after.id,
      })
      return rows.map((row) => ({ id: row.id as string, nickname: row.nickname as string }))
    },
  },
  normalize: (rows) => rows.map((row) => [row.id, row.nickname]),
})

// ---------------------------------------------------------------- incoming requests

interface RequestRow {
  requesterId: string
  requestId: string
}

const incomingRequests = defineScenario<null, RequestRow[]>({
  name: "social-incoming-requests",
  title: "Pending incoming friend requests for the focus user (first page, newest first)",
  notes:
    "App path: social_read_page surface requests, direction incoming, through PostgREST as service_role. " +
    "Seed: three strangers have asked the focus user at every scale.",
  async setup() {
    return null
  },
  contenders: {
    async app(ctx) {
      const data = await callEnvelope(ctx.service, "social_read_page", {
        p_actor_id: ctx.focusUserId,
        p_surface: "requests",
        p_direction: "incoming",
        p_query: null,
        p_after_key: null,
        p_expected_revision: null,
      })
      const rows = data.rows as { item: { profile: { id: string }; requestId: string } }[]
      return rows.map((row) => ({ requesterId: row.item.profile.id, requestId: row.item.requestId }))
    },
    async sql(ctx) {
      return ctx.sql<RequestRow>(
        `SELECT f.requested_by AS "requesterId", f.request_id AS "requestId"
         FROM public.social_friendships f
         JOIN public.users u ON u.id = f.requested_by AND NOT u.is_sandbox AND u.public_access_disabled_at IS NULL
         WHERE f.status = 'pending' AND (f.user_low = $1 OR f.user_high = $1) AND f.requested_by <> $1
           AND NOT EXISTS (SELECT 1 FROM public.user_blocks b
             WHERE (b.blocker_id = $1 AND b.blocked_id = f.requested_by) OR (b.blocker_id = f.requested_by AND b.blocked_id = $1))
         ORDER BY f.created_at DESC, f.request_id DESC
         LIMIT ${PAGE}`,
        [ctx.focusUserId]
      )
    },
    async cypher(ctx) {
      const rows = await ctx.cypher(
        `MATCH (me:User {id: $userId})<-[r:REQUESTED]-(requester:User)
         WHERE ${PUBLISHABLE_CYPHER("requester")} AND NOT EXISTS { (me)-[:BLOCKS]-(requester) }
         RETURN requester.id AS requesterId, r.request_id AS requestId
         ORDER BY r.created_at DESC, r.request_id DESC
         LIMIT ${PAGE}`,
        { userId: ctx.focusUserId }
      )
      return rows.map((row) => ({ requesterId: row.requesterId as string, requestId: row.requestId as string }))
    },
  },
  normalize: (rows) => rows.map((row) => [row.requesterId, row.requestId]),
})

// ---------------------------------------------------------------- pair checks

interface PairAnswer {
  friends: boolean
  blocked: boolean
}

function pairCheck(
  kind: string,
  pick: (ctx: BenchContext) => string,
  expected: PairAnswer
): Scenario<{ viewerId: string }, PairAnswer> {
  return defineScenario<{ viewerId: string }, PairAnswer>({
    name: `social-pair-${kind}`,
    title: `Is the viewer a friend of / blocked with the focus user? (viewer: ${kind})`,
    notes:
      "No app contender: sharing_private.pair_is_friends / pair_is_blocked are not exposed through PostgREST; the app only " +
      "reaches them inside sharing_read_context and the social functions (see visibility-viewer-*). sql calls the two helpers " +
      `directly. Expected answer from the seed: friends=${expected.friends}, blocked=${expected.blocked}.`,
    async setup(ctx) {
      return { viewerId: pick(ctx) }
    },
    contenders: {
      async sql(ctx, { viewerId }) {
        const rows = await ctx.sql<PairAnswer>(
          "SELECT sharing_private.pair_is_friends($2, $1) AS friends, sharing_private.pair_is_blocked($2, $1) AS blocked",
          [ctx.focusUserId, viewerId]
        )
        return rows[0]
      },
      async cypher(ctx, { viewerId }) {
        const rows = await ctx.cypher(
          `MATCH (owner:User {id: $ownerId}), (viewer:User {id: $viewerId})
           WITH owner, viewer, EXISTS { (viewer)-[:BLOCKS]-(owner) } AS blocked
           RETURN blocked, (NOT blocked AND EXISTS { (viewer)-[:FRIENDS_WITH]-(owner) }) AS friends`,
          { ownerId: ctx.focusUserId, viewerId }
        )
        if (rows.length === 0) throw new Error("viewer or owner missing from the graph")
        return { friends: rows[0].friends as boolean, blocked: rows[0].blocked as boolean }
      },
    },
    normalize: (answer) => {
      // A wrong answer from every contender would still "agree"; hold them to the seed.
      if (answer.friends !== expected.friends || answer.blocked !== expected.blocked) {
        throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(answer)}`)
      }
      return { friends: answer.friends, blocked: answer.blocked }
    },
  })
}

const pairChecks = [
  pairCheck("friend", (ctx) => ctx.friendUserIds[0], { friends: true, blocked: false }),
  pairCheck("stranger", (ctx) => ctx.strangerUserIds[5], { friends: false, blocked: false }),
  pairCheck("blocker", (ctx) => ctx.strangerUserIds[4], { friends: false, blocked: true }),
  pairCheck("blocked", (ctx) => ctx.strangerUserIds[3], { friends: false, blocked: true }),
]

// ---------------------------------------------------------------- forward-looking: friends of friends, mutual friends

interface Suggestion {
  id: string
  mutual: number
}

/** Accepted friends of $1, without direction. */
const FRIEND_IDS_SQL = (param: string) => `
  SELECT f.user_high AS id FROM public.social_friendships f WHERE f.status = 'accepted' AND f.user_low = ${param}
  UNION ALL
  SELECT f.user_low FROM public.social_friendships f WHERE f.status = 'accepted' AND f.user_high = ${param}`

function friendsOfFriends(
  kind: string,
  pick: (ctx: BenchContext) => string,
  extraNote: string
): Scenario<{ userId: string }, Suggestion[]> {
  return defineScenario<{ userId: string }, Suggestion[]>({
    name: `social-fof-${kind}`,
    title: `NOT AN APP FEATURE: friends-of-friends who are not yet friends, top 20 by mutual friends (user: ${kind})`,
    notes:
      "Forward-looking, not an existing app feature: friend suggestions. No app contender. Excludes the user, current friends, " +
      "anyone blocked either way, and unpublishable users. Ranked by number of mutual friends, then id. " +
      extraNote,
    async setup(ctx) {
      return { userId: pick(ctx) }
    },
    contenders: {
      async sql(ctx, { userId }) {
        const rows = await ctx.sql<{ id: string; mutual: number }>(
          `WITH mine AS (${FRIEND_IDS_SQL("$1")}),
           candidates AS (
             SELECT CASE WHEN f.user_low = m.id THEN f.user_high ELSE f.user_low END AS id
             FROM mine m
             JOIN public.social_friendships f ON f.status = 'accepted' AND (f.user_low = m.id OR f.user_high = m.id)
           )
           SELECT c.id, count(*)::int AS mutual
           FROM candidates c
           JOIN public.users u ON u.id = c.id AND NOT u.is_sandbox AND u.public_access_disabled_at IS NULL
           WHERE c.id <> $1 AND c.id NOT IN (SELECT id FROM mine)
             AND NOT EXISTS (SELECT 1 FROM public.user_blocks b
               WHERE (b.blocker_id = $1 AND b.blocked_id = c.id) OR (b.blocker_id = c.id AND b.blocked_id = $1))
           GROUP BY c.id
           ORDER BY mutual DESC, c.id
           LIMIT 20`,
          [userId]
        )
        return rows.map((row) => ({ id: row.id, mutual: Number(row.mutual) }))
      },
      async cypher(ctx, { userId }) {
        const rows = await ctx.cypher(
          `MATCH (me:User {id: $userId})-[:FRIENDS_WITH]-(:User)-[:FRIENDS_WITH]-(candidate:User)
           WHERE candidate <> me AND NOT EXISTS { (me)-[:FRIENDS_WITH]-(candidate) }
             AND NOT EXISTS { (me)-[:BLOCKS]-(candidate) } AND ${PUBLISHABLE_CYPHER("candidate")}
           RETURN candidate.id AS id, count(*) AS mutual
           ORDER BY mutual DESC, id
           LIMIT 20`,
          { userId }
        )
        return rows.map((row) => ({ id: row.id as string, mutual: Number(row.mutual) }))
      },
    },
    normalize: (rows) => rows.map((row) => [row.id, row.mutual]),
  })
}

const fof = [
  friendsOfFriends(
    "focus",
    (ctx) => ctx.focusUserId,
    "For the focus user the answer is empty by construction (every friend-of-a-friend in the seed is already the focus user's friend), " +
      "but both engines still expand every two-hop path."
  ),
  friendsOfFriends(
    "friend",
    (ctx) => ctx.friendUserIds[0],
    "From friend 0, whose ring neighbours have friends it does not."
  ),
]

const mutualFriends = defineScenario<{ otherId: string }, string[]>({
  name: "social-mutual-friends",
  title: "NOT AN APP FEATURE: mutual friends of the focus user and friend 0",
  notes:
    "Forward-looking, not an existing app feature. No app contender. Intersection of both users' accepted friends, sorted by id.",
  async setup(ctx) {
    return { otherId: ctx.friendUserIds[0] }
  },
  contenders: {
    async sql(ctx, { otherId }) {
      const rows = await ctx.sql<{ id: string }>(
        `SELECT a.id FROM (${FRIEND_IDS_SQL("$1")}) a
         INTERSECT
         SELECT b.id FROM (${FRIEND_IDS_SQL("$2")}) b
         ORDER BY 1`,
        [ctx.focusUserId, otherId]
      )
      return rows.map((row) => row.id)
    },
    async cypher(ctx, { otherId }) {
      const rows = await ctx.cypher(
        `MATCH (a:User {id: $userId})-[:FRIENDS_WITH]-(mutual:User)-[:FRIENDS_WITH]-(b:User {id: $otherId})
         RETURN DISTINCT mutual.id AS id ORDER BY id`,
        { userId: ctx.focusUserId, otherId }
      )
      return rows.map((row) => row.id as string)
    },
  },
  normalize: (ids) => ids,
})

const scenarios: Scenario<never, unknown>[] = [
  friendsFirstPage,
  friendsLaterPage,
  incomingRequests,
  ...pairChecks,
  ...fof,
  mutualFriends,
] as unknown as Scenario<never, unknown>[]

export default scenarios
