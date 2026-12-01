import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET, POST } from "./route"
import { mediaGcWorkerResponse } from "@/lib/media/server/gc-worker"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getBackendRpc } from "@/lib/data/rpc"

vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: vi.fn(() => ({ rpc: vi.fn(), storage: { from: vi.fn() } })),
}))
vi.mock("@/lib/media/server/gc-worker", () => ({
  mediaGcWorkerResponse: vi.fn(async () => new Response(JSON.stringify({ claimed: 0, deleted: 0, retry: 0, deferred: 0 }), { status: 200 })),
}))
vi.mock("@/lib/media/server/gc-deps", () => ({
  createMediaGcDependencies: vi.fn(() => ({ rpc: vi.fn(), remove: vi.fn() })),
}))

describe("GET/POST /api/media/gc", () => {
  const originalCron = process.env.CRON_SECRET
  const originalWorker = process.env.MEDIA_GC_WORKER_SECRET

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = "c".repeat(32)
    delete process.env.MEDIA_GC_WORKER_SECRET
  })

  afterEach(() => {
    process.env.CRON_SECRET = originalCron
    process.env.MEDIA_GC_WORKER_SECRET = originalWorker
  })

  it("forwards Vercel GET cron as POST to the shared worker", async () => {
    const request = new Request("http://localhost/api/media/gc", {
      method: "GET",
      headers: { authorization: `Bearer ${"c".repeat(32)}` },
    })
    const response = await GET(request as never)
    expect(response.status).toBe(200)
    expect(mediaGcWorkerResponse).toHaveBeenCalledTimes(1)
    const forwarded = vi.mocked(mediaGcWorkerResponse).mock.calls[0]![0]
    expect(forwarded.method).toBe("POST")
  })

  it("accepts POST from pg_net or the Edge function", async () => {
    const request = new Request("http://localhost/api/media/gc", { method: "POST" })
    await POST(request as never)
    expect(mediaGcWorkerResponse).toHaveBeenCalled()
  })

  it("in supabase mode builds the worker dependencies exactly as before", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    await POST(new Request("http://localhost/api/media/gc", { method: "POST" }) as never)
    const factory = vi.mocked(mediaGcWorkerResponse).mock.calls[0]![2]
    factory()
    expect(createMediaGcDependencies).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createMediaGcDependencies).mock.calls[0]).toHaveLength(1)
    vi.unstubAllEnvs()
  })

  describe("neo4j mode", () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it("without GRAPH_OWNS_STORAGE runs nothing and says so", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.stubEnv("GRAPH_OWNS_STORAGE", "false")
      const response = await GET(new Request("http://localhost/api/media/gc", { method: "GET" }) as never)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ claimed: 0, deleted: 0, retry: 0, deferred: 0, skipped: "graph_does_not_own_storage" })
      // The secret check still runs, with dependencies that claim nothing and never remove or complete.
      const [forwarded, secret, factory] = vi.mocked(mediaGcWorkerResponse).mock.calls[0]!
      expect(forwarded.method).toBe("POST")
      expect(secret).toBe("c".repeat(32))
      const deps = factory()
      const signal = new AbortController().signal
      expect(await deps.rpc("media_claim_gc", { p_limit: 4 }, signal)).toEqual({ data: { ok: true, data: { assets: [] } }, error: null })
      expect(createMediaGcDependencies).not.toHaveBeenCalled()
      expect(createSupabaseServiceClient).not.toHaveBeenCalled()
    })

    it("without GRAPH_OWNS_STORAGE passes a failed secret check through", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.mocked(mediaGcWorkerResponse).mockResolvedValueOnce(new Response(null, { status: 401 }))
      const response = await POST(new Request("http://localhost/api/media/gc", { method: "POST" }) as never)
      expect(response.status).toBe(401)
    })

    it("with GRAPH_OWNS_STORAGE routes the worker's RPCs through the backend router", async () => {
      vi.stubEnv("DATA_BACKEND", "neo4j")
      vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
      await POST(new Request("http://localhost/api/media/gc", { method: "POST" }) as never)
      vi.mocked(mediaGcWorkerResponse).mock.calls[0]![2]()
      expect(createMediaGcDependencies).toHaveBeenCalledWith(expect.anything(), getBackendRpc)
    })
  })
})
