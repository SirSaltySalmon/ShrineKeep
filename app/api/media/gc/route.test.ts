import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET, POST, maxDuration } from "./route"
import { drainMediaGc } from "@/lib/media/server/gc-worker"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { reconcileMediaAssets, ReconcileBreakerError } from "@/lib/media/server/reconcile"
import { createSupabaseServiceClient } from "@/lib/supabase/service"

const order = vi.hoisted(() => [] as string[])

vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: vi.fn(() => ({ rpc: vi.fn(), storage: { from: vi.fn() } })),
}))
vi.mock("@/lib/media/server/gc-worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/media/server/gc-worker")>()
  return {
    rejectWorkerRequest: actual.rejectWorkerRequest,
    drainMediaGc: vi.fn(async () => {
      order.push("drain")
      return { claimed: 2, examined: 3, deleted: 2, retry: 0, deferred: 0, batches: 2 }
    }),
  }
})
vi.mock("@/lib/media/server/gc-deps", () => ({
  createMediaGcDependencies: vi.fn(() => ({ rpc: vi.fn(), remove: vi.fn() })),
}))
vi.mock("@/lib/media/server/reconcile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/media/server/reconcile")>()
  return {
    ReconcileBreakerError: actual.ReconcileBreakerError,
    reconcileMediaAssets: vi.fn(async () => {
      order.push("reconcile")
      return { scanned: 10, referenced: 9, queued: 1, complete: true }
    }),
  }
})
vi.mock("@/lib/monitoring/sentry", () => ({ captureRouteException: vi.fn() }))

const SECRET = "c".repeat(32)
const authorized = (method: "GET" | "POST") =>
  new Request("http://localhost/api/media/gc", { method, headers: { authorization: `Bearer ${SECRET}` } }) as never

describe("GET/POST /api/media/gc", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    order.length = 0
    vi.stubEnv("CRON_SECRET", SECRET)
    vi.stubEnv("MEDIA_GC_WORKER_SECRET", "")
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("allows a minute", () => {
    expect(maxDuration).toBe(60)
  })

  it("rejects a wrong bearer before building any client", async () => {
    const response = await POST(new Request("http://localhost/api/media/gc", { method: "POST" }) as never)
    expect(response.status).toBe(401)
    expect(createSupabaseServiceClient).not.toHaveBeenCalled()
    expect(drainMediaGc).not.toHaveBeenCalled()
  })

  it("in supabase mode drains against a time budget, without reconcile", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const response = await GET(authorized("GET"))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ claimed: 2, deleted: 2, retry: 0, deferred: 0 })
    expect(reconcileMediaAssets).not.toHaveBeenCalled()
    expect(createMediaGcDependencies).toHaveBeenCalledTimes(1)
    const options = vi.mocked(drainMediaGc).mock.calls[0]![1]
    expect(options.budgetMs).toBeGreaterThan(40_000)
    expect(options.budgetMs).toBeLessThanOrEqual(50_000)
  })

  describe("neo4j mode", () => {
    it("without GRAPH_OWNS_STORAGE runs nothing and says so", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.stubEnv("GRAPH_OWNS_STORAGE", "false")
      const response = await GET(authorized("GET"))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        claimed: 0,
        deleted: 0,
        retry: 0,
        deferred: 0,
        skipped: "graph_does_not_own_storage",
      })
      expect(createSupabaseServiceClient).not.toHaveBeenCalled()
      expect(drainMediaGc).not.toHaveBeenCalled()
    })

    it("without GRAPH_OWNS_STORAGE still checks the secret", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      const response = await POST(new Request("http://localhost/api/media/gc", { method: "POST" }) as never)
      expect(response.status).toBe(401)
    })

    it("with GRAPH_OWNS_STORAGE reconciles, then drains", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
      const response = await POST(authorized("POST"))
      expect(response.status).toBe(200)
      expect(order).toEqual(["reconcile", "drain"])
      expect(await response.json()).toEqual({
        claimed: 2,
        deleted: 2,
        retry: 0,
        deferred: 0,
        reconcile: { scanned: 10, referenced: 9, queued: 1, complete: true },
      })
    })

    it("reports a tripped breaker and still drains what was queued before", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
      vi.mocked(reconcileMediaAssets).mockRejectedValueOnce(new ReconcileBreakerError(100, 90))
      const response = await POST(authorized("POST"))
      expect(response.status).toBe(503)
      expect(drainMediaGc).toHaveBeenCalledTimes(1)
      expect((await response.json()).reconcile).toEqual({ error: "breaker", scanned: 100, unreferenced: 90 })
    })
  })
})
