import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureGraphUser: vi.fn(),
  graph: { loadRoot: vi.fn(), listFolderBoxes: vi.fn(), listFolderItems: vi.fn(), listTags: vi.fn() },
  supabase: { loadRoot: vi.fn(), listFolderBoxes: vi.fn(), listFolderItems: vi.fn(), listTags: vi.fn() },
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { getUser: mocks.getUser } }),
}))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mocks.ensureGraphUser }))
vi.mock("@/lib/data/dashboard/neo4j", () => ({ createGraphDashboard: () => mocks.graph }))
vi.mock("@/lib/data/dashboard/supabase", () => ({ createSupabaseDashboard: () => mocks.supabase }))

const call = (query: string) => GET(new NextRequest(`http://localhost/api/data/latency${query}`))

describe("GET /api/data/latency", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } })
  })

  it("answers 401 without a session and touches neither store", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } })
    const response = await call("?run=neo4j&op=tags")
    expect(response.status).toBe(401)
    expect(mocks.graph.listTags).not.toHaveBeenCalled()
    expect(mocks.supabase.listTags).not.toHaveBeenCalled()
  })

  it("rejects an unknown run or op", async () => {
    expect((await call("?run=neo4j&op=everything")).status).toBe(400)
    expect((await call("?run=delete")).status).toBe(400)
  })

  it("runs one graph read for the session user and returns timings only", async () => {
    mocks.graph.listTags.mockResolvedValue([{ id: "tag-1", name: "secret" }])
    const response = await call("?run=neo4j&op=tags")
    expect(response.status).toBe(200)
    expect(mocks.ensureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mocks.graph.listTags).toHaveBeenCalledWith("user-1")
    const body = await response.json()
    expect(Object.keys(body).sort()).toEqual(["authMs", "op", "region", "run", "storeMs"])
    expect(JSON.stringify(body)).not.toContain("secret")
  })

  it("probes both stores the same number of times and caps n", async () => {
    const response = await call("?run=probe&n=500")
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.n).toBe(30)
    // One first call, two warm-up rounds, then n recorded rounds per store.
    expect(mocks.graph.loadRoot).toHaveBeenCalledTimes(33)
    expect(mocks.supabase.loadRoot).toHaveBeenCalledTimes(33)
    expect(body.neo4j).toHaveProperty("p50")
    expect(body.supabase).toHaveProperty("p50")
  })
})
