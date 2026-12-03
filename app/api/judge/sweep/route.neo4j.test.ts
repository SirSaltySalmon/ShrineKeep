import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cronRequest, routeMocks } from "@/lib/testing/route-mocks"
import { GET } from "./route"

const { mockDeleteUserStorage, mockPurgeAccountGraph, mockBackendRpc } = vi.hoisted(() => ({
  mockDeleteUserStorage: vi.fn(),
  mockPurgeAccountGraph: vi.fn(),
  mockBackendRpc: vi.fn(),
}))
const { mockGraphConfigured, mockHeartbeat } = vi.hoisted(() => ({
  mockGraphConfigured: vi.fn(() => false),
  mockHeartbeat: vi.fn(),
}))
vi.mock("@/lib/graph/driver", () => ({ isGraphConfigured: mockGraphConfigured }))
vi.mock("@/lib/graph/heartbeat", () => ({ writeGraphHeartbeat: mockHeartbeat }))

vi.mock("@/lib/supabase/service", async () => (await import("@/lib/testing/route-mocks")).supabaseServiceModule())
vi.mock("@/lib/monitoring/sentry", async () => (await import("@/lib/testing/route-mocks")).sentryModule())
vi.mock("@/lib/moderation/delete-user-storage", () => ({ deleteUserStorage: mockDeleteUserStorage }))
vi.mock("@/lib/data/account", () => ({ purgeAccountGraph: mockPurgeAccountGraph }))
vi.mock("@/lib/data/rpc", () => ({ getBackendRpc: () => mockBackendRpc }))

const FIRST = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const SECOND = "7a2c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

type Row = { user_id: string; enqueued_at: string }

/** A fake service client: `sandbox_purge_queue` pages served in order, every call recorded. */
function queue(pages: (Row[] | Error)[]) {
  const calls: string[] = []
  const filters: string[] = []
  let page = 0
  const builder: Record<string, unknown> = {}
  const isFilters: unknown[][] = []
  for (const name of ["select", "order", "limit", "in"]) builder[name] = vi.fn(() => builder)
  builder.is = vi.fn((...args: unknown[]) => {
    isFilters.push(args)
    return builder
  })
  builder.or = vi.fn((filter: string) => {
    filters.push(filter)
    return builder
  })
  builder.then = (resolve: (value: unknown) => void) => {
    const next = pages[page++]
    resolve(
      next instanceof Error ? { data: null, error: { message: next.message } } : { data: next ?? [], error: null }
    )
  }
  const eq = vi.fn(async (_column: string, id: string) => {
    calls.push(`queue:${id}`)
    return { error: null }
  })
  routeMocks.createSupabaseServiceClient.mockReturnValue({
    from: vi.fn(() => ({
      ...builder,
      delete: vi.fn(() => ({ eq })),
      update: vi.fn(() => ({
        eq: vi.fn((_column: string, id: string) => ({
          is: async () => {
            calls.push(`kept:${id}`)
            return { error: null }
          },
        })),
      })),
    })),
  })
  mockPurgeAccountGraph.mockImplementation(async (id: string) => {
    calls.push(`graph:${id}`)
  })
  mockDeleteUserStorage.mockImplementation(async (_client: unknown, id: string) => {
    calls.push(`storage:${id}`)
    return { itemPhotosDeleted: 0, avatarsDeleted: 0 }
  })
  mockBackendRpc.mockImplementation(async (name: string) => {
    calls.push(`rpc:${name}`)
    return { data: { ok: true, data: { removedNotifications: 0 } }, error: null }
  })
  return { calls, filters, isFilters, eq }
}

const SWEEP_URL = "http://localhost/api/judge/sweep"

/** `null` sends no `Authorization` header. */
function sweep(secret: string | null = "secret") {
  return GET(cronRequest(SWEEP_URL, secret ?? undefined))
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

describe("GET /api/judge/sweep (neo4j mode)", () => {
  const env = { secret: process.env.CRON_SECRET, backend: process.env.DATA_BACKEND }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.CRON_SECRET = "secret"
    process.env.DATA_BACKEND = "neo4j"
  })
  afterEach(() => {
    restoreEnv("CRON_SECRET", env.secret)
    restoreEnv("DATA_BACKEND", env.backend)
    vi.restoreAllMocks()
  })

  it("purges each queued account graph first, then storage, then the row; retention runs once at the end", async () => {
    const { calls } = queue([
      [
        { user_id: FIRST, enqueued_at: "2026-12-01T00:00:00.000001+00:00" },
        { user_id: SECOND, enqueued_at: "2026-12-01T00:00:00.000002+00:00" },
      ],
    ])
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 2, failed: 0 })
    expect(calls).toEqual([
      `graph:${FIRST}`,
      `storage:${FIRST}`,
      `queue:${FIRST}`,
      `graph:${SECOND}`,
      `storage:${SECOND}`,
      `queue:${SECOND}`,
      "rpc:social_retain_history",
    ])
  })

  it("keeps the row when the storage purge was skipped, and walks past it with the keyset cursor", async () => {
    const row = { user_id: FIRST, enqueued_at: "2026-12-01T00:00:00.000001+00:00" }
    const fullPage = Array.from({ length: 50 }, () => row)
    const { calls, filters, isFilters, eq } = queue([fullPage, []])
    mockDeleteUserStorage.mockResolvedValue({ itemPhotosDeleted: 0, avatarsDeleted: 0, skipped: true })
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 0, failed: 0, kept: 50 })
    expect(eq).not.toHaveBeenCalled()
    // The second page starts strictly after the last row seen, so skipped rows are not re-read.
    expect(filters).toEqual([
      `enqueued_at.gt."${row.enqueued_at}",and(enqueued_at.eq."${row.enqueued_at}",user_id.gt.${FIRST})`,
    ])
    expect(calls.filter((call) => call === "rpc:social_retain_history")).toHaveLength(1)
    expect(calls.filter((call) => call === `kept:${FIRST}`)).toHaveLength(50)
    // Storage does not belong to the graph yet: only rows whose graph still needs purging are read.
    expect(isFilters).toEqual([
      ["graph_purged_at", null],
      ["graph_purged_at", null],
    ])
  })

  it("reads every row once the graph owns storage", async () => {
    process.env.GRAPH_OWNS_STORAGE = "true"
    try {
      const { isFilters } = queue([[]])
      await sweep()
      expect(isFilters).toEqual([])
    } finally {
      delete process.env.GRAPH_OWNS_STORAGE
    }
  })

  it("goes on past one failing account, and stops after three failures in a row", async () => {
    const rows = [FIRST, SECOND, "a", "b", "c", "d"].map((id, index) => ({
      user_id: id === FIRST || id === SECOND ? id : `${id}0000000-0000-4000-8000-000000000000`,
      enqueued_at: `2026-12-01T00:00:0${index}+00:00`,
    }))
    const { calls } = queue([rows])
    mockPurgeAccountGraph.mockImplementation(async (id: string) => {
      calls.push(`graph:${id}`)
      if (id !== SECOND) throw new Error("graph down")
    })
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 1, failed: 4 })
    // FIRST fails, SECOND is purged, then a, b, c fail in a row and d is never tried.
    expect(calls.filter((call) => call.startsWith("graph:"))).toHaveLength(5)
    expect(calls).toContain(`queue:${SECOND}`)
  })

  it("still runs the retention when the queue cannot be read, and reports the read without echoing it", async () => {
    const { calls } = queue([new Error("permission denied")])
    const response = await sweep()
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      error: "Failed to read the purge queue",
      purged: 0,
      failed: 0,
    })
    expect(routeMocks.captureRouteException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "sandbox_purge_queue: permission denied" }),
      expect.objectContaining({ route: "/api/judge/sweep" })
    )
    expect(calls).toEqual(["rpc:social_retain_history"])
  })

  it("keeps the queue row when the graph delete fails, so the next run retries", async () => {
    const { eq } = queue([[{ user_id: FIRST, enqueued_at: "2026-12-01T00:00:00+00:00" }]])
    mockPurgeAccountGraph.mockRejectedValue(new Error("graph down"))
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 0, failed: 1 })
    expect(mockDeleteUserStorage).not.toHaveBeenCalled()
    expect(eq).not.toHaveBeenCalled()
  })

  it("reports a failed retention without failing the sweep", async () => {
    queue([[]])
    mockBackendRpc.mockResolvedValue({ data: null, error: { message: "graph down" } })
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 0, failed: 0, retention_failed: true })
    expect(mockBackendRpc).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["no cron secret", null],
    ["a wrong cron secret", "secreT"],
    ["the secret as a prefix", "secret2"],
  ])("never reaches the graph with %s", async (_label, secret) => {
    const response = await sweep(secret)
    expect(response.status).toBe(401)
    await expect(response.text()).resolves.toBe("Unauthorized")
    expect(routeMocks.createSupabaseServiceClient).not.toHaveBeenCalled()
    expect(mockPurgeAccountGraph).not.toHaveBeenCalled()
    expect(mockBackendRpc).not.toHaveBeenCalled()
  })

  it("rejects every request while CRON_SECRET is unset", async () => {
    delete process.env.CRON_SECRET
    const response = await sweep("")
    expect(response.status).toBe(401)
    expect(mockPurgeAccountGraph).not.toHaveBeenCalled()
  })

  it("answers an unexpected failure with a fixed message and reports it", async () => {
    routeMocks.createSupabaseServiceClient.mockImplementationOnce(() => {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY is required")
    })
    const response = await sweep()
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Sweep failed" })
    expect(routeMocks.captureRouteException).toHaveBeenCalledTimes(1)
  })
})

describe("GET /api/judge/sweep (supabase mode)", () => {
  const env = { secret: process.env.CRON_SECRET, backend: process.env.DATA_BACKEND }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = "secret"
    delete process.env.DATA_BACKEND
  })
  afterEach(() => {
    restoreEnv("CRON_SECRET", env.secret)
    restoreEnv("DATA_BACKEND", env.backend)
  })

  it("purges storage and deletes the row, without running the graph retention", async () => {
    const { calls } = queue([[{ user_id: FIRST, enqueued_at: "2026-12-01T00:00:00+00:00" }]])
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 1, failed: 0 })
    expect(calls).toEqual([`graph:${FIRST}`, `storage:${FIRST}`, `queue:${FIRST}`])
  })
})

describe("GET /api/judge/sweep (graph heartbeat)", () => {
  const env = { secret: process.env.CRON_SECRET, backend: process.env.DATA_BACKEND }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.CRON_SECRET = "secret"
    delete process.env.DATA_BACKEND
    mockGraphConfigured.mockReturnValue(true)
    mockHeartbeat.mockResolvedValue({ at: "2026-12-02T04:00:00Z", beats: 1 })
  })
  afterEach(() => {
    restoreEnv("CRON_SECRET", env.secret)
    restoreEnv("DATA_BACKEND", env.backend)
    mockGraphConfigured.mockReturnValue(false)
    vi.restoreAllMocks()
  })

  it("beats once per run whenever a graph is configured, in supabase mode too", async () => {
    queue([[]])
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 0, failed: 0 })
    expect(mockHeartbeat).toHaveBeenCalledTimes(1)
  })

  it("does not beat when no graph is configured", async () => {
    mockGraphConfigured.mockReturnValue(false)
    queue([[]])
    await sweep()
    expect(mockHeartbeat).not.toHaveBeenCalled()
  })

  it("reports a failed beat without failing the sweep", async () => {
    mockHeartbeat.mockRejectedValue(new Error("paused"))
    queue([[{ user_id: FIRST, enqueued_at: "2026-12-01T00:00:00+00:00" }]])
    const response = await sweep()
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 1, failed: 0, heartbeat_failed: true })
  })

  it("does not beat without the cron secret", async () => {
    const response = await sweep(null)
    expect(response.status).toBe(401)
    expect(mockHeartbeat).not.toHaveBeenCalled()
  })
})
