import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { callGraphRpc } from "@/lib/data/rpc"
import { createSocialReadCore } from "@/lib/social/server/read-core"
import { callBoth, cleanupSocialNodes } from "./social_test_support"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 })

/**
 * One fixture, seeded in Postgres with fixed timestamps (many of them tied, so
 * the id tie-break decides order and page boundaries) and copied to the graph
 * by the importer. Ids and timestamps are the same in both stores, so pages
 * compare exactly.
 *
 * - U0: friends with U1..U25 (U21 sandbox, U22 public access disabled, U23
 *   blocked by U0, U20 blocks U0: hidden); names to search.
 * - U1: incoming requests from U2..U25, outgoing to U26, U27.
 * - U2: blocks U3..U27.
 * - U3: notifications from U4..U27 (read, resolved, actionable, hidden actors).
 * - U27: 105 unread notifications from U26 (count capped).
 */
let world: ParityWorld
let ids: string[]

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()

beforeAll(async () => {
  world = await createParityWorld({ users: 28 })
  ids = world.users.map((user) => user.id)
  const db = world.pg
  const service = async (sql: string, params: unknown[]) => {
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      await client.query(
        `SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true)`
      )
      await client.query(sql, params)
      await client.query("COMMIT")
    } finally {
      client.release()
    }
  }
  await db.query("UPDATE public.users SET name = 'RemoteAlpha' WHERE id = $1", [ids[2]])
  await db.query("UPDATE public.users SET name = '100%fun' WHERE id = $1", [ids[3]])
  await db.query("UPDATE public.users SET name = '   ' WHERE id = $1", [ids[4]])
  await db.query("UPDATE public.users SET name = 'under_score' WHERE id = $1", [ids[5]])
  await db.query("UPDATE public.users SET name = 'Remote Beta' WHERE id = $1", [ids[6]])
  await service("UPDATE public.users SET is_sandbox = true WHERE id = $1", [ids[21]])
  await db.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [ids[22]])

  const friendship = (
    a: string,
    b: string,
    requester: string,
    status: string,
    created: string,
    accepted: string | null
  ) =>
    db.query(
      `INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, created_at, accepted_at)
       VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $3, $4, $5, $6)`,
      [a, b, requester, status, created, accepted]
    )
  for (let n = 1; n <= 25; n++) {
    // floor(n / 2): pairs of friends share an acceptance time.
    await friendship(ids[0], ids[n], ids[0], "accepted", at(0), at(10 + Math.floor(n / 2)))
  }
  await db.query(
    "INSERT INTO public.user_blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3), ($4, $5, $3)",
    [ids[0], ids[23], at(1), ids[20], ids[0]]
  )
  for (let n = 2; n <= 25; n++) await friendship(ids[1], ids[n], ids[n], "pending", at(100 + Math.floor(n / 3)), null)
  await friendship(ids[1], ids[26], ids[1], "pending", at(200), null)
  await friendship(ids[1], ids[27], ids[1], "pending", at(200), null)
  for (let n = 3; n <= 27; n++) {
    await db.query("INSERT INTO public.user_blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)", [
      ids[2],
      ids[n],
      at(300 + Math.floor(n / 4)),
    ])
  }

  // U4 has a pending request to U3: its notification is actionable.
  await friendship(ids[3], ids[4], ids[4], "pending", at(400), null)
  await db.query(
    `INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id, created_at)
     SELECT $1::uuid, $2::uuid, 'request', request_id, $3 FROM public.social_friendships
     WHERE user_low = least($1::uuid, $2::uuid) AND user_high = greatest($1::uuid, $2::uuid)`,
    [ids[3], ids[4], at(400)]
  )
  await db.query("INSERT INTO public.user_blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)", [
    ids[3],
    ids[6],
    at(1),
  ])
  for (let n = 5; n <= 27; n++) {
    const kind = n % 3 === 0 ? "request" : "acceptance"
    for (let copy = 0; copy < (n % 4 === 0 ? 2 : 1); copy++) {
      await db.query(
        `INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id, created_at, read_at, resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          ids[3],
          ids[n],
          kind,
          randomUUID(),
          at(400 + Math.floor(n / 5)),
          n % 5 === 0 ? at(500) : null,
          n % 7 === 0 ? at(500) : null,
        ]
      )
    }
  }
  await db.query(
    `INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id, created_at)
     SELECT $1, $2, 'acceptance', gen_random_uuid(), $3::timestamptz + (g || ' seconds')::interval FROM generate_series(1, 105) g`,
    [ids[27], ids[26], at(600)]
  )
  await world.syncGraph()
})

afterAll(async () => {
  if (!world) return
  await cleanupSocialNodes(world)
  await world.cleanup()
})

async function same(args: Record<string, unknown>) {
  const { sql, graph } = await callBoth(world, "social_read_page", args)
  expect(sql.error).toBeNull()
  expect(graph.error).toBeNull()
  expect(graph.data).toEqual(sql.data)
  return graph.data as {
    ok: boolean
    data: {
      rows: { key: { value: string; id: string } }[]
      revision: string
      unreadCount?: number
      unreadCountCapped?: boolean
    }
  }
}

function page(actor: number, surface: string, extra: Record<string, unknown> = {}) {
  return {
    p_actor_id: ids[actor],
    p_surface: surface,
    p_direction: null,
    p_query: null,
    p_after_key: null,
    p_expected_revision: null,
    ...extra,
  }
}

/** Walk every page the way the read core does (cursor = the 20th row's key) and compare each one. */
async function walk(actor: number, surface: string, extra: Record<string, unknown> = {}) {
  const pages = []
  let result = await same(page(actor, surface, extra))
  pages.push(result)
  while (result.ok && result.data.rows.length === 21) {
    result = await same(
      page(actor, surface, {
        ...extra,
        p_after_key: result.data.rows[19].key,
        p_expected_revision: result.data.revision,
      })
    )
    pages.push(result)
  }
  return pages
}

describe("social_read_page on Neo4j matches the SQL function", () => {
  it("friends: more than one page, hidden friends left out, ties broken by id", async () => {
    const pages = await walk(0, "friends")
    expect(pages).toHaveLength(2)
    expect(pages[0].data.rows).toHaveLength(21)
    expect(pages[1].data.rows.length).toBeGreaterThan(0)
    const seen = pages
      .flatMap((p, index) => (index === 0 ? p.data.rows.slice(0, 20) : p.data.rows))
      .map((row) => row.key.id)
    expect(seen).toHaveLength(21)
    expect(seen).not.toContain(ids[20])
    expect(seen).not.toContain(ids[21])
    expect(seen).not.toContain(ids[22])
    expect(seen).not.toContain(ids[23])
  })

  it("friends search: case-insensitive substring, literal % and _, the Collector fallback name", async () => {
    for (const query of [
      "remote",
      "RemoteAlpha",
      "%",
      "_",
      "  alpha  ",
      "collector-",
      ids[4].slice(-8),
      "nobody",
      "   ",
    ]) {
      await same(page(0, "friends", { p_query: query }))
    }
    const remote = await same(page(0, "friends", { p_query: "remote" }))
    expect(remote.data.rows).toHaveLength(2)
    expect((await same(page(0, "friends", { p_query: "%" }))).data.rows).toHaveLength(1)
  })

  it("requests: incoming over two pages and outgoing", async () => {
    const incoming = await walk(1, "requests", { p_direction: "incoming" })
    expect(incoming).toHaveLength(2)
    const outgoing = await walk(1, "requests", { p_direction: "outgoing" })
    expect(outgoing[0].data.rows).toHaveLength(2)
  })

  it("blocks: two pages, user ids only", async () => {
    const pages = await walk(2, "blocks")
    expect(pages).toHaveLength(2)
  })

  it("notifications: pages, unread count, actionable requests, hidden actors", async () => {
    const pages = await walk(3, "notifications")
    expect(pages.length).toBeGreaterThanOrEqual(2)
    expect(pages[0].data.unreadCountCapped).toBe(false)
    const items = pages
      .flatMap((p) => p.data.rows)
      .map((row) => (row as unknown as { item: Record<string, unknown> }).item)
    expect(items.filter((item) => item.actionableRequest !== null)).toHaveLength(1)
    expect(items.some((item) => item.readAt !== null)).toBe(true)
    expect(items.some((item) => (item.actor as { id: string }).id === ids[6])).toBe(false)
    const capped = await same(page(27, "notifications"))
    expect(capped.data.unreadCount).toBe(100)
    expect(capped.data.unreadCountCapped).toBe(true)
    await walk(27, "notifications")
    // An empty surface for a user with nothing in it.
    await same(page(26, "notifications"))
    await same(page(5, "friends"))
  })

  it("refusals and their order: actor, revision, arguments, cursor key", async () => {
    const { data } = await same(page(0, "friends"))
    const revision = data.revision
    const cases: Record<string, unknown>[] = [
      page(0, "nope"),
      page(0, "friends", { p_surface: null }),
      page(0, "requests"),
      page(0, "requests", { p_direction: "sideways" }),
      page(0, "friends", { p_direction: "incoming" }),
      page(0, "blocks", { p_query: "x" }),
      page(0, "blocks", { p_query: "   " }),
      page(0, "friends", { p_query: "x".repeat(65) }),
      page(0, "friends", { p_query: " ".repeat(65) }),
      page(0, "friends", { p_query: "é".repeat(64) }),
      page(0, "friends", { p_after_key: { id: "bad", value: "bad" } }),
      page(0, "friends", { p_after_key: { id: randomUUID(), value: "not a time" } }),
      page(0, "friends", { p_after_key: { id: randomUUID() } }),
      page(0, "friends", { p_after_key: { id: randomUUID(), value: 5 } }),
      page(0, "friends", { p_after_key: [1, 2] }),
      page(0, "friends", { p_after_key: "text" }),
      page(0, "friends", { p_after_key: { id: randomUUID(), value: "2026-13-01T00:00:00+00:00" } }),
      page(0, "friends", { p_after_key: { id: randomUUID(), value: "2026-02-30T00:00:00Z" } }),
      page(0, "friends", { p_after_key: { id: randomUUID(), value: "2026-02-01T25:00:00Z" } }),
      page(0, "friends", { p_after_key: { id: ids[5].toUpperCase(), value: "2026-01-01 00:15:00+00", extra: true } }),
      page(0, "friends", { p_after_key: { id: ids[5], value: "2026-01-01" } }),
      page(0, "friends", { p_expected_revision: "999999" }),
      page(0, "nope", { p_expected_revision: "999999" }),
      page(0, "friends", { p_expected_revision: revision }),
      page(0, "nope", { p_actor_id: randomUUID(), p_expected_revision: "999999" }),
      page(0, "friends", { p_actor_id: null }),
    ]
    for (const args of cases) await same(args)

    for (const args of [
      page(0, "friends", { p_actor_id: "nope" }),
      page(0, "friends", { p_expected_revision: "1.5" }),
    ]) {
      const { sql, graph } = await callBoth(world, "social_read_page", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })

  it("the read core returns the same pages and cursors on both backends", async () => {
    const secret = "x".repeat(40)
    const sqlCore = createSocialReadCore((name, args) => world.service.rpc(name, args), secret)
    const graphCore = createSocialReadCore((name, args) => callGraphRpc(name, args), secret)
    for (const [actor, read] of [
      [0, (core: typeof sqlCore, actorId: string, cursor?: string) => core.friends(actorId, { cursor })],
      [0, (core: typeof sqlCore, actorId: string) => core.friends(actorId, { query: "Remote" })],
      [
        1,
        (core: typeof sqlCore, actorId: string, cursor?: string) =>
          core.requests(actorId, { direction: "incoming", cursor }),
      ],
      [2, (core: typeof sqlCore, actorId: string, cursor?: string) => core.blocks(actorId, { cursor })],
      [3, (core: typeof sqlCore, actorId: string, cursor?: string) => core.notifications(actorId, { cursor })],
    ] as const) {
      const first = await read(sqlCore, ids[actor])
      expect(first.ok).toBe(true)
      expect(await read(graphCore, ids[actor])).toEqual(first)
      const cursor = first.ok ? (first.data as { nextCursor: string | null }).nextCursor : null
      if (cursor) {
        const second = await read(sqlCore, ids[actor], cursor)
        expect(second.ok).toBe(true)
        expect(await read(graphCore, ids[actor], cursor)).toEqual(second)
      }
    }
  })
})
