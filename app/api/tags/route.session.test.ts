import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NextRequest } from "next/server"
import { GET, POST } from "./route"

/**
 * Which session check each handler pays for. The read verifies the JWT with
 * `getClaims()` (local with asymmetric signing keys); the write must still ask
 * the Auth server with `getUser()`, so a deleted user cannot write.
 */

const { mockCreateSupabaseServerClient, graph, mockListTags } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  graph: { createGraphTag: vi.fn(), updateGraphTag: vi.fn(), deleteGraphTag: vi.fn() },
  mockListTags: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: mockCreateSupabaseServerClient }))
vi.mock("@/lib/judge/sandbox", () => ({ assertSandboxNotExpired: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock("@/lib/data/backend", () => ({ getDataBackend: () => "neo4j" }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: vi.fn() }))
vi.mock("@/lib/data/tags/neo4j", () => graph)
vi.mock("@/lib/data/dashboard", () => ({ getDashboardData: () => ({ listTags: mockListTags }) }))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function clientWithBothChecks() {
  const auth = {
    getClaims: vi.fn().mockResolvedValue({ data: { claims: { sub: USER } }, error: null }),
    getUser: vi.fn().mockResolvedValue({ data: { user: { id: USER } }, error: null }),
  }
  mockCreateSupabaseServerClient.mockResolvedValue({ auth })
  return auth
}

describe("/api/tags session checks", () => {
  beforeEach(() => vi.clearAllMocks())

  it("GET verifies the session with getClaims and never calls getUser", async () => {
    const auth = clientWithBothChecks()
    mockListTags.mockResolvedValue([])
    const response = await GET()
    expect(response.status).toBe(200)
    expect(auth.getClaims).toHaveBeenCalledTimes(1)
    expect(auth.getUser).not.toHaveBeenCalled()
    expect(mockListTags).toHaveBeenCalledWith(USER)
  })

  it("POST still asks the Auth server with getUser", async () => {
    const auth = clientWithBothChecks()
    graph.createGraphTag.mockResolvedValue({ status: "ok", tag: { id: "t", name: "New", color: "blue" } })
    const request = new Request("http://localhost/api/tags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "New" }),
    }) as unknown as NextRequest
    const response = await POST(request)
    expect(response.status).toBe(200)
    expect(auth.getUser).toHaveBeenCalledTimes(1)
    expect(auth.getClaims).not.toHaveBeenCalled()
  })
})
