import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { writeRows } from "@/lib/graph/tx"
import {
  call,
  callBoth,
  cleanupSocialNodes,
  friendship,
  pendingRequest,
  seedCooldown,
  seedRateLimit,
  socialState,
  type Store,
} from "./social_test_support"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const worlds: ParityWorld[] = []

afterAll(async () => {
  for (const world of worlds) {
    await cleanupSocialNodes(world)
    await world.cleanup()
  }
})

async function newWorld(users: number, prepare?: (world: ParityWorld) => Promise<void>): Promise<ParityWorld> {
  const world = await createParityWorld({ users })
  worlds.push(world)
  if (prepare) {
    await prepare(world)
    await world.syncGraph()
  }
  return world
}

type Envelope = { ok: boolean; data?: unknown; error?: { code: string; status: number; retryAfterSeconds?: number } }

/** Same envelope from both stores; `retryAfterSeconds` depends on the clock, so it only has to be close. */
function expectSameEnvelope(sql: Envelope, graph: Envelope) {
  if (sql?.error?.code === "rate_limited") {
    expect(graph?.error?.code).toBe("rate_limited")
    expect(graph.error?.status).toBe(429)
    expect(Number.isSafeInteger(graph.error?.retryAfterSeconds)).toBe(true)
    expect(graph.error!.retryAfterSeconds!).toBeGreaterThan(0)
    expect(Math.abs(graph.error!.retryAfterSeconds! - sql.error.retryAfterSeconds!)).toBeLessThanOrEqual(2)
    expect(Object.keys(graph.error!).sort()).toEqual(Object.keys(sql.error).sort())
    return
  }
  expect(graph).toEqual(sql)
}

interface Step {
  actor: number | string | null
  target: number | string | null
  operation: string | null
  /** Where accept / decline / cancel take their expected request id and version from. */
  request?: "pending" | "friendship" | "random"
  version?: string
  expect?: string
}

function id(world: ParityWorld, who: number | string | null): string | null {
  return typeof who === "number" ? world.users[who].id : who
}

async function argsFor(world: ParityWorld, store: Store, step: Step): Promise<Record<string, unknown>> {
  const actor = id(world, step.actor)
  const target = id(world, step.target)
  let expectedRequestId: string | null = null
  let expectedVersion: string | null = null
  if (step.request === "random") {
    expectedRequestId = randomUUID()
    expectedVersion = step.version ?? "1"
  } else if (step.request && actor && target) {
    const found =
      step.request === "pending"
        ? await pendingRequest(world, store, actor, target)
        : await friendship(world, store, actor, target)
    expectedRequestId = found?.requestId ?? randomUUID()
    expectedVersion = step.version ?? found?.version ?? "1"
  }
  return {
    actor_id: actor,
    target_id: target,
    operation: step.operation,
    expected_request_id: expectedRequestId,
    expected_version: expectedVersion,
  }
}

/** Run each step on both stores, compare every envelope and the social state after each step. */
async function run(world: ParityWorld, steps: Step[]) {
  const results: Envelope[] = []
  for (const step of steps) {
    const sql = await world.service.rpc("social_mutate", await argsFor(world, "sql", step))
    const graph = await call(world, "graph", "social_mutate", await argsFor(world, "graph", step))
    expect(sql.error, JSON.stringify(step)).toBeNull()
    expect(graph.error, JSON.stringify(step)).toBeNull()
    expectSameEnvelope(sql.data, graph.data)
    if (step.expect) {
      expect(step.expect === "ok" ? graph.data.ok : graph.data.error?.code, JSON.stringify(step)).toBe(
        step.expect === "ok" ? true : step.expect
      )
    }
    expect(await socialState(world, "graph"), JSON.stringify(step)).toEqual(await socialState(world, "sql"))
    results.push(graph.data)
  }
  return results
}

describe("social_mutate on Neo4j matches the SQL function", () => {
  it("the request life cycle: send, duplicate and opposite sends, stale accepts, accept, unfriend, cooldowns", async () => {
    const world = await newWorld(4)
    await run(world, [
      { actor: 0, target: 1, operation: "send_request", expect: "ok" },
      // A retry changes nothing: no second notification, no rate budget, no revision bump.
      { actor: 0, target: 1, operation: "send_request", expect: "ok" },
      // The opposite request answers ok and does not accept.
      { actor: 1, target: 0, operation: "send_request", expect: "ok" },
      { actor: 0, target: 1, operation: "accept", request: "pending", expect: "stale_request" },
      { actor: 1, target: 0, operation: "accept", request: "random", expect: "stale_request" },
      { actor: 1, target: 0, operation: "accept", request: "pending", version: "2", expect: "stale_request" },
      {
        actor: 1,
        target: 0,
        operation: "decline",
        request: "pending",
        version: "9223372036854775807",
        expect: "stale_request",
      },
      { actor: 1, target: 0, operation: "cancel", request: "pending", expect: "stale_request" },
      { actor: 1, target: 0, operation: "accept", request: "pending", expect: "ok" },
      { actor: 1, target: 0, operation: "accept", request: "friendship", expect: "stale_request" },
      { actor: 0, target: 1, operation: "send_request", expect: "ok" },
      { actor: 0, target: 1, operation: "unfriend", expect: "ok" },
      { actor: 1, target: 0, operation: "unfriend", expect: "stale_request" },
      { actor: 0, target: 1, operation: "send_request", expect: "rate_limited" },
      { actor: 1, target: 0, operation: "send_request", expect: "rate_limited" },
      // Decline and cancel leave a cooldown too.
      { actor: 2, target: 3, operation: "send_request", expect: "ok" },
      { actor: 3, target: 2, operation: "cancel", request: "pending", expect: "stale_request" },
      { actor: 2, target: 3, operation: "cancel", request: "pending", expect: "ok" },
      { actor: 3, target: 2, operation: "send_request", expect: "rate_limited" },
      { actor: 1, target: 2, operation: "send_request", expect: "ok" },
      { actor: 2, target: 1, operation: "decline", request: "pending", expect: "ok" },
      { actor: 2, target: 1, operation: "decline", request: "pending", expect: "stale_request" },
      { actor: 1, target: 2, operation: "send_request", expect: "rate_limited" },
      { actor: 0, target: 3, operation: "unfriend", expect: "stale_request" },
    ])
  })

  it("blocks in both directions, and what they hide and remove", async () => {
    const world = await newWorld(4)
    await run(world, [
      { actor: 0, target: 1, operation: "send_request", expect: "ok" },
      { actor: 2, target: 3, operation: "send_request", expect: "ok" },
      { actor: 3, target: 2, operation: "accept", request: "pending", expect: "ok" },
      // Blocking removes a pending request and resolves the pair's notifications both ways.
      { actor: 1, target: 0, operation: "block", expect: "ok" },
      { actor: 1, target: 0, operation: "block", expect: "ok" },
      { actor: 0, target: 1, operation: "send_request", expect: "not_found" },
      { actor: 1, target: 0, operation: "send_request", expect: "not_found" },
      { actor: 0, target: 1, operation: "unfriend", expect: "not_found" },
      { actor: 0, target: 1, operation: "block", expect: "ok" },
      { actor: 1, target: 0, operation: "unblock", expect: "ok" },
      // The reverse block still stands.
      { actor: 1, target: 0, operation: "send_request", expect: "not_found" },
      { actor: 0, target: 1, operation: "unblock", expect: "ok" },
      { actor: 0, target: 1, operation: "unblock", expect: "ok" },
      { actor: 1, target: 0, operation: "send_request", expect: "ok" },
      // Blocking a friend ends the friendship and resolves the acceptance notification.
      { actor: 2, target: 3, operation: "block", expect: "ok" },
      { actor: 3, target: 2, operation: "accept", request: "pending", expect: "not_found" },
      { actor: 2, target: 3, operation: "unblock", expect: "ok" },
      { actor: 2, target: 3, operation: "unfriend", expect: "stale_request" },
    ])
  })

  it("refuses bad input, missing and unpublishable users, in the SQL order", async () => {
    const world = await newWorld(5, async (w) => {
      await w.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [w.users[2].id])
      // protect_sandbox_columns keeps the flag unless the writer is service_role.
      const client = await w.pg.connect()
      try {
        await client.query("BEGIN")
        await client.query(
          `SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true)`
        )
        await client.query("UPDATE public.users SET is_sandbox = true WHERE id = $1", [w.users[3].id])
        await client.query("COMMIT")
      } finally {
        client.release()
      }
    })
    const ghost = randomUUID()
    await run(world, [
      { actor: null, target: 1, operation: "send_request", expect: "authentication_required" },
      { actor: null, target: null, operation: "explode", expect: "authentication_required" },
      { actor: 0, target: 0, operation: "send_request", expect: "invalid_input" },
      { actor: 0, target: null, operation: "block", expect: "invalid_input" },
      { actor: 0, target: 1, operation: "explode", expect: "invalid_input" },
      { actor: 0, target: 1, operation: null, expect: "invalid_input" },
      { actor: ghost, target: 1, operation: "send_request", expect: "mutation_forbidden" },
      { actor: 0, target: ghost, operation: "send_request", expect: "not_found" },
      { actor: 0, target: ghost, operation: "block", expect: "not_found" },
      // Unpublishable or sandbox actors cannot act at all; unpublishable targets can still be blocked.
      { actor: 2, target: 1, operation: "block", expect: "mutation_forbidden" },
      { actor: 3, target: 1, operation: "send_request", expect: "mutation_forbidden" },
      { actor: 0, target: 2, operation: "send_request", expect: "not_found" },
      { actor: 0, target: 3, operation: "send_request", expect: "not_found" },
      { actor: 0, target: 2, operation: "block", expect: "ok" },
      { actor: 0, target: 3, operation: "unblock", expect: "ok" },
      { actor: 1, target: 4, operation: "send_request", expect: "ok" },
      { actor: 4, target: 1, operation: "accept", request: "pending", expect: "ok" },
    ])
  })

  it("upper-case ids are the same users; malformed ids and versions fail the cast on both", async () => {
    const world = await newWorld(2)
    const [a, b] = world.users
    await run(world, [
      { actor: a.id.toUpperCase(), target: b.id.toUpperCase(), operation: "send_request", expect: "ok" },
    ])
    for (const args of [
      {
        actor_id: "nope",
        target_id: b.id,
        operation: "send_request",
        expected_request_id: null,
        expected_version: null,
      },
      { actor_id: a.id, target_id: b.id, operation: "accept", expected_request_id: "bad", expected_version: "1" },
      {
        actor_id: null,
        target_id: b.id,
        operation: "accept",
        expected_request_id: randomUUID(),
        expected_version: "x1",
      },
    ]) {
      const { sql, graph } = await callBoth(world, "social_mutate", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })

  it("rate limits: 10 sends a minute and 50 a day, from seeded windows", async () => {
    const world = await newWorld(4)
    const [a] = world.users
    await seedRateLimit(world, a.id, "minute", 9)
    // The tenth send in the minute still goes through and fills the window.
    await run(world, [{ actor: 0, target: 1, operation: "send_request", expect: "ok" }])
    const [limited] = await run(world, [{ actor: 0, target: 2, operation: "send_request", expect: "rate_limited" }])
    expect(limited.error?.retryAfterSeconds).toBeLessThanOrEqual(61)

    const other = world.users[3].id
    await seedRateLimit(world, other, "day", 50)
    const [daily] = await run(world, [{ actor: 3, target: 2, operation: "send_request", expect: "rate_limited" }])
    expect(daily.error?.retryAfterSeconds).toBeLessThanOrEqual(86_401)
  })

  it("a seeded pair cooldown blocks only that pair and reports its expiry", async () => {
    const world = await newWorld(3)
    await seedCooldown(world, world.users[0].id, world.users[1].id, 3600)
    const [limited] = await run(world, [
      { actor: 0, target: 1, operation: "send_request", expect: "rate_limited" },
      { actor: 0, target: 2, operation: "send_request", expect: "ok" },
      { actor: 1, target: 0, operation: "send_request", expect: "ok" },
    ])
    expect(limited.error?.retryAfterSeconds).toBeGreaterThan(3590)
  })
})

describe("social_send_request on Neo4j matches the SQL function", () => {
  async function send(
    world: ParityWorld,
    actor: number | string | null,
    target: number | string | null,
    key: string | null
  ) {
    const args = { actor_id: id(world, actor), target_id: id(world, target), idempotency_key: key }
    const { sql, graph } = await callBoth(world, "social_send_request", args)
    expect(sql.error).toBeNull()
    expect(graph.error).toBeNull()
    expectSameEnvelope(sql.data, graph.data)
    expect(await socialState(world, "graph")).toEqual(await socialState(world, "sql"))
    return graph.data as Envelope
  }

  it("replays by key, refuses key reuse for another target, records only successful sends", async () => {
    const world = await newWorld(4)
    const key = randomUUID()
    expect((await send(world, 0, 1, key)).ok).toBe(true)
    const before = (await socialState(world, "graph")).revisions
    expect((await send(world, 0, 1, key)).ok).toBe(true)
    expect((await socialState(world, "graph")).revisions).toEqual(before)
    expect((await send(world, 0, 2, key)).error?.code).toBe("idempotency_conflict")

    for (const store of ["sql", "graph"] as const) {
      const pending = await pendingRequest(world, store, world.users[0].id, world.users[1].id)
      const result = await call(world, store, "social_mutate", {
        actor_id: world.users[0].id,
        target_id: world.users[1].id,
        operation: "cancel",
        expected_request_id: pending?.requestId,
        expected_version: pending?.version,
      })
      expect(result.data.ok).toBe(true)
    }
    // The old key is acknowledged without recreating the request; a new key meets the cooldown.
    expect((await send(world, 0, 1, key)).ok).toBe(true)
    expect(await pendingRequest(world, "graph", world.users[0].id, world.users[1].id)).toBeNull()
    expect((await send(world, 0, 1, randomUUID())).error?.code).toBe("rate_limited")
    expect((await socialState(world, "graph")).receipts).toHaveLength(1)

    // A send to an already pending pair is a success, so it leaves a receipt.
    expect((await send(world, 2, 3, randomUUID())).ok).toBe(true)
    expect((await send(world, 2, 3, randomUUID())).ok).toBe(true)
    expect((await socialState(world, "graph")).receipts).toHaveLength(3)

    // A disabled actor cannot replay.
    await world.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [world.users[0].id])
    await writeRows("MATCH (u:User {id: $id}) SET u.public_access_disabled_at = datetime()", { id: world.users[0].id })
    expect((await send(world, 0, 1, key)).error?.code).toBe("mutation_forbidden")
  })

  it("refusals: no actor, no key, self, unknown target", async () => {
    const world = await newWorld(2)
    expect((await send(world, null, 1, randomUUID())).error?.code).toBe("authentication_required")
    expect((await send(world, 0, 1, null)).error?.code).toBe("invalid_input")
    expect((await send(world, 0, 0, randomUUID())).error?.code).toBe("invalid_input")
    expect((await send(world, 0, null, randomUUID())).error?.code).toBe("invalid_input")
    expect((await send(world, 0, randomUUID(), randomUUID())).error?.code).toBe("not_found")
    expect((await send(world, randomUUID(), 1, randomUUID())).error?.code).toBe("mutation_forbidden")
    const { sql, graph } = await callBoth(world, "social_send_request", {
      actor_id: world.users[0].id,
      target_id: world.users[1].id,
      idempotency_key: "k",
    })
    expect(sql.error?.code).toBe("22P02")
    expect(graph.error?.code).toBe("22P02")
  })
})
