import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { writeRows } from "@/lib/graph/tx"
import { parseInterval } from "./social_retain_history"
import { callBoth, cleanupSocialNodes, socialState } from "./social_test_support"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const worlds: ParityWorld[] = []

afterAll(async () => {
  for (const world of worlds) {
    await cleanupSocialNodes(world)
    await world.cleanup()
  }
})

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()

/** U0 receives notifications from U1..U4; U0 blocks U2; U3 is not publishable; U4 notifies U1 too. */
async function notificationWorld(): Promise<{ world: ParityWorld; ids: string[]; notes: Record<string, string> }> {
  const world = await createParityWorld({ users: 5 })
  worlds.push(world)
  const ids = world.users.map((user) => user.id)
  const db = world.pg
  await db.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [ids[3]])
  await db.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2)", [ids[0], ids[2]])
  const notes: Record<string, string> = {}
  const add = async (name: string, recipient: string, actor: string, read: boolean, resolved: boolean) => {
    notes[name] = randomUUID()
    await db.query(
      `INSERT INTO public.social_notifications (id, recipient_id, actor_id, kind, event_id, created_at, read_at, resolved_at)
       VALUES ($1, $2, $3, 'acceptance', $4, $5, $6, $7)`,
      [
        notes[name],
        recipient,
        actor,
        randomUUID(),
        at(Object.keys(notes).length),
        read ? at(100) : null,
        resolved ? at(100) : null,
      ]
    )
  }
  await add("fromU1", ids[0], ids[1], false, false)
  await add("fromU1resolved", ids[0], ids[1], false, true)
  await add("fromU1read", ids[0], ids[1], true, false)
  await add("fromU2blocked", ids[0], ids[2], false, false)
  await add("fromU3hidden", ids[0], ids[3], false, false)
  await add("fromU4", ids[0], ids[4], false, false)
  await add("toU1", ids[1], ids[4], false, false)
  await world.syncGraph()
  return { world, ids, notes }
}

async function mark(world: ParityWorld, args: Record<string, unknown>) {
  const { sql, graph } = await callBoth(world, "social_mark_read", args)
  expect(sql.error).toBeNull()
  expect(graph.error).toBeNull()
  expect(graph.data).toEqual(sql.data)
  expect(await socialState(world, "graph")).toEqual(await socialState(world, "sql"))
  return graph.data as { ok: boolean; data?: { revision: string }; error?: { code: string } }
}

describe("social_mark_read on Neo4j matches the SQL function", () => {
  it("by ids: only the actor's unread ones change; the revision moves only when something changed", async () => {
    const { world, ids, notes } = await notificationWorld()
    const first = await mark(world, {
      p_actor_id: ids[0],
      p_notification_ids: [notes.fromU1, notes.toU1, randomUUID()],
      p_all_visible: false,
    })
    expect(first.ok).toBe(true)
    const again = await mark(world, {
      p_actor_id: ids[0],
      p_notification_ids: [notes.fromU1, notes.fromU1read],
      p_all_visible: false,
    })
    expect(again.data?.revision).toBe(first.data?.revision)
    // Ids mark hidden actors' notifications too; nulls in the list are ignored.
    await mark(world, {
      p_actor_id: ids[0],
      p_notification_ids: [notes.fromU3hidden.toUpperCase(), null],
      p_all_visible: false,
    })
    // No ids and not all-visible passes the SQL's check and changes nothing.
    await mark(world, { p_actor_id: ids[0], p_notification_ids: null, p_all_visible: false })
    await mark(world, { p_actor_id: ids[0], p_notification_ids: null, p_all_visible: null })
  })

  it("all visible: skips blocked and unpublishable actors, includes resolved ones", async () => {
    const { world, ids } = await notificationWorld()
    expect((await mark(world, { p_actor_id: ids[0], p_notification_ids: null, p_all_visible: true })).ok).toBe(true)
    const state = await socialState(world, "graph")
    expect(
      state.notifications
        .filter((note) => note.recipient === "U0" && !note.read)
        .map((note) => note.actor)
        .sort()
    ).toEqual(["U2", "U3"])
    await mark(world, { p_actor_id: ids[0], p_all_visible: true })
    await mark(world, { p_actor_id: ids[1], p_all_visible: true })
  })

  it("refusals in the SQL order", async () => {
    const { world, ids, notes } = await notificationWorld()
    const cases: Record<string, unknown>[] = [
      { p_actor_id: null, p_notification_ids: [notes.fromU1], p_all_visible: false },
      { p_actor_id: randomUUID(), p_notification_ids: [notes.fromU1], p_all_visible: false },
      { p_actor_id: randomUUID(), p_notification_ids: [], p_all_visible: false },
      { p_actor_id: ids[0], p_notification_ids: [], p_all_visible: false },
      { p_actor_id: ids[0], p_notification_ids: Array.from({ length: 101 }, () => randomUUID()), p_all_visible: false },
      { p_actor_id: ids[0], p_notification_ids: Array.from({ length: 100 }, () => randomUUID()), p_all_visible: false },
      { p_actor_id: ids[0], p_notification_ids: [notes.fromU1], p_all_visible: true },
      { p_actor_id: ids[0], p_notification_ids: [], p_all_visible: null },
    ]
    for (const args of cases) await mark(world, args)
    for (const args of [
      { p_actor_id: ids[0], p_notification_ids: ["bad"], p_all_visible: false },
      { p_actor_id: "bad", p_notification_ids: null, p_all_visible: true },
    ]) {
      const { sql, graph } = await callBoth(world, "social_mark_read", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })
})

describe("social_retain_history on Neo4j matches the SQL function", () => {
  it("removes old resolved notifications and read acceptances, keeps pending requests and unread acceptances, drops expired limits", async () => {
    const world = await createParityWorld({ users: 3 })
    worlds.push(world)
    const ids = world.users.map((user) => user.id)
    const db = world.pg
    const old = "1990-01-01T00:00:00Z"
    const rows: [string, string, string, string | null, string | null][] = [
      // recipient, actor, kind, read_at, resolved_at
      [ids[0], ids[1], "request", null, old],
      [ids[0], ids[2], "request", null, null],
      [ids[1], ids[0], "acceptance", old, null],
      [ids[1], ids[2], "acceptance", null, null],
      [ids[2], ids[0], "acceptance", old, old],
    ]
    for (const [recipient, actor, kind, read, resolved] of rows) {
      await db.query(
        `INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id, created_at, read_at, resolved_at)
         VALUES ($1, $2, $3, gen_random_uuid(), $4, $5, $6)`,
        [recipient, actor, kind, old, read, resolved]
      )
    }
    // A recent resolved one stays.
    await db.query(
      `INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id, resolved_at) VALUES ($1, $2, 'request', gen_random_uuid(), now())`,
      [ids[2], ids[1]]
    )
    await db.query(
      `INSERT INTO sharing_private.social_rate_limits (actor_id, scope, window_start, count, expires_at)
       VALUES ($1, 'minute', $2, 3, $2::timestamptz + interval '1 minute'), ($1, 'day', now(), 1, now() + interval '1 day')`,
      [ids[0], old]
    )
    await world.syncGraph()
    // The importer does not copy rate limits: mirror the two rows.
    await writeRows(
      `MATCH (u:User {id: $id})
       CREATE (u)-[:HAS_RATE_LIMIT]->(:SocialRateLimit {actor_id: u.id, scope: 'minute', window_start: datetime($old), count: 3, expires_at: datetime($old) + duration('PT1M')})
       CREATE (u)-[:HAS_RATE_LIMIT]->(:SocialRateLimit {actor_id: u.id, scope: 'day', window_start: datetime(), count: 1, expires_at: datetime() + duration('P1D')})`,
      { id: ids[0], old }
    )
    expect(await socialState(world, "graph")).toEqual(await socialState(world, "sql"))

    // 30 years keeps everyone else's data out of reach: only these 1990 rows are that old.
    const { sql, graph } = await callBoth(world, "social_retain_history", { p_retention: "30 years" })
    expect(sql.error).toBeNull()
    expect(graph.error).toBeNull()
    expect(graph.data).toEqual(sql.data)
    expect(graph.data).toEqual({ ok: true, data: { removedNotifications: 3 } })
    const state = await socialState(world, "graph")
    expect(state).toEqual(await socialState(world, "sql"))
    expect(state.notifications).toHaveLength(3)
    expect(state.limits).toEqual([{ actor: "U0", scope: "day", count: 1 }])
  })

  it("refuses a null or negative retention; a malformed one fails the cast", async () => {
    const world = await createParityWorld({ users: 1 })
    worlds.push(world)
    for (const retention of [null, "-1 day", "1 day ago", "P-2D"]) {
      const { sql, graph } = await callBoth(world, "social_retain_history", { p_retention: retention })
      expect(sql.error).toBeNull()
      expect(graph.error).toBeNull()
      expect(graph.data).toEqual(sql.data)
      expect(graph.data).toEqual({ ok: false, error: { code: "invalid_input", status: 400 } })
    }
    const { sql, graph } = await callBoth(world, "social_retain_history", { p_retention: "forever" })
    expect(sql.error?.code).toBe("22007")
    expect(graph.error?.code).toBe("22007")
  })

  it("parses the interval forms an operator would type as Postgres does", () => {
    expect(parseInterval("90 days")).toEqual({ months: 0, days: 90, micros: 0 })
    expect(parseInterval("1 year 2 mons 3 days 04:05:06")).toEqual({
      months: 14,
      days: 3,
      micros: (4 * 3600 + 5 * 60 + 6) * 1_000_000,
    })
    expect(parseInterval("@ 3 hours ago")).toEqual({ months: 0, days: 0, micros: -3 * 3600 * 1_000_000 })
    expect(parseInterval("P1Y2M3DT4H")).toEqual({ months: 14, days: 3, micros: 4 * 3600 * 1_000_000 })
    expect(parseInterval("1.5 months")).toEqual({ months: 1, days: 15, micros: 0 })
    expect(parseInterval("45")).toEqual({ months: 0, days: 0, micros: 45_000_000 })
    expect(parseInterval("2w")).toEqual({ months: 0, days: 14, micros: 0 })
    expect(parseInterval("forever")).toBeNull()
    expect(parseInterval("")).toBeNull()
  })
})
