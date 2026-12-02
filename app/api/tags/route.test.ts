import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DELETE, GET, PATCH, POST } from "./route"

const { mockCreateSupabaseServerClient, mockBackend, graph, mockEnsureGraphUser, mockListTags } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockBackend: vi.fn(() => "supabase"),
  graph: {
    createGraphTag: vi.fn(),
    updateGraphTag: vi.fn(),
    deleteGraphTag: vi.fn(),
  },
  mockEnsureGraphUser: vi.fn(),
  mockListTags: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/judge/sandbox", () => ({
  assertSandboxNotExpired: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock("@/lib/data/backend", () => ({
  getDataBackend: mockBackend,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

vi.mock("@/lib/data/tags/neo4j", () => graph)

vi.mock("@/lib/data/dashboard", () => ({
  getDashboardData: () => ({ listTags: mockListTags }),
}))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const TAG = "11111111-2222-4333-8444-555555555555"

function makeRequest(method: string, body?: unknown, search = ""): Request {
  return new Request(`http://localhost/api/tags${search}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  })
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("/api/tags", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBackend.mockReturnValue("supabase")
  })

  it("GET returns 401 when unauthenticated", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })
    const response = await GET()
    expect(response.status).toBe(401)
  })

  it("POST returns 400 when name missing", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "u1" } } }) },
    })
    const response = await POST(makeRequest("POST", { name: "" }) as any)
    expect(response.status).toBe(400)
  })

  it("PATCH returns 400 when no update fields provided", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "u1" } } }) },
    })
    const response = await PATCH(makeRequest("PATCH", { id: "tag-1" }) as any)
    expect(response.status).toBe(400)
  })
})

describe("/api/tags in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBackend.mockReturnValue("neo4j")
  })

  let errorSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => errorSpy.mockRestore())

  it("answers 401 without a session and never touches the graph", async () => {
    signedIn(null)
    const responses = [
      await GET(),
      await POST(makeRequest("POST", { name: "New" }) as any),
      await PATCH(makeRequest("PATCH", { id: TAG, name: "New" }) as any),
      await DELETE(makeRequest("DELETE", undefined, `?id=${TAG}`) as any),
    ]
    for (const response of responses) expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(mockListTags).not.toHaveBeenCalled()
    expect(graph.createGraphTag).not.toHaveBeenCalled()
    expect(graph.updateGraphTag).not.toHaveBeenCalled()
    expect(graph.deleteGraphTag).not.toHaveBeenCalled()
  })

  it("answers 400 on ids that are not UUIDs", async () => {
    signedIn({ id: USER })
    const patch = await PATCH(makeRequest("PATCH", { id: "1 OR 1=1", name: "x" }) as any)
    expect(patch.status).toBe(400)
    await expect(patch.json()).resolves.toEqual({ error: "Invalid tag id" })
    const missing = await DELETE(makeRequest("DELETE") as any)
    expect(missing.status).toBe(400)
    const bad = await DELETE(makeRequest("DELETE", undefined, "?id=not-a-uuid") as any)
    expect(bad.status).toBe(400)
    expect(graph.updateGraphTag).not.toHaveBeenCalled()
    expect(graph.deleteGraphTag).not.toHaveBeenCalled()
  })

  it("GET lists the session user's tags sorted by colour then name", async () => {
    signedIn({ id: USER })
    mockListTags.mockResolvedValue([
      { id: "t1", name: "b", color: "blue" },
      { id: "t2", name: "a", color: "blue" },
      { id: "t3", name: "z", color: "red" },
    ])
    const response = await GET()
    expect(response.status).toBe(200)
    expect((await response.json()).map((tag: { id: string }) => tag.id)).toEqual(["t3", "t2", "t1"])
    expect(mockListTags).toHaveBeenCalledWith(USER)
  })

  it("POST creates for the session user, trims, defaults the colour and keeps the error contract", async () => {
    signedIn({ id: USER })
    graph.createGraphTag.mockResolvedValueOnce({ status: "ok", tag: { id: TAG, name: "New", color: "blue" } })
    const ok = await POST(makeRequest("POST", { name: "  New ", color: "pink", user_id: "someone-else" }) as any)
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({ id: TAG, name: "New", color: "blue" })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(graph.createGraphTag).toHaveBeenCalledWith(USER, "New", "blue", 256)

    graph.createGraphTag.mockResolvedValueOnce({ status: "duplicate" })
    const duplicate = await POST(makeRequest("POST", { name: "New", color: "red" }) as any)
    expect(duplicate.status).toBe(400)
    await expect(duplicate.json()).resolves.toEqual({ error: "A tag with this name already exists." })

    graph.createGraphTag.mockResolvedValueOnce({ status: "limit" })
    const limit = await POST(makeRequest("POST", { name: "More" }) as any)
    expect(limit.status).toBe(400)
    await expect(limit.json()).resolves.toEqual({ error: "Maximum 256 tags. Delete some in Settings > Tags." })

    graph.createGraphTag.mockRejectedValueOnce(new Error("Neo4j: connection refused"))
    const failed = await POST(makeRequest("POST", { name: "More" }) as any)
    expect(failed.status).toBe(500)
    await expect(failed.json()).resolves.toEqual({ error: "Failed to create tag" })
  })

  it("PATCH updates the session user's tag and answers like the Supabase path", async () => {
    signedIn({ id: USER })
    graph.updateGraphTag.mockResolvedValueOnce({ status: "ok", tag: { id: TAG, name: "Renamed", color: "red" } })
    const ok = await PATCH(makeRequest("PATCH", { id: TAG.toUpperCase(), name: " Renamed ", color: "red" }) as any)
    expect(ok.status).toBe(200)
    expect(graph.updateGraphTag).toHaveBeenCalledWith(USER, TAG.toUpperCase(), { name: "Renamed", color: "red" })

    graph.updateGraphTag.mockResolvedValueOnce({ status: "duplicate" })
    const duplicate = await PATCH(makeRequest("PATCH", { id: TAG, name: "Taken" }) as any)
    expect(duplicate.status).toBe(400)
    await expect(duplicate.json()).resolves.toEqual({ error: "A tag with this name already exists." })

    graph.updateGraphTag.mockResolvedValueOnce({ status: "not_found" })
    const missing = await PATCH(makeRequest("PATCH", { id: TAG, color: "green" }) as any)
    expect(missing.status).toBe(500)
    await expect(missing.json()).resolves.toEqual({ error: "Failed to update tag" })
  })

  it("DELETE removes the session user's tag", async () => {
    signedIn({ id: USER })
    graph.deleteGraphTag.mockResolvedValueOnce({ deleted: true })
    const response = await DELETE(makeRequest("DELETE", undefined, `?id=${TAG}&userId=someone-else`) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ deleted: true })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(graph.deleteGraphTag).toHaveBeenCalledWith(USER, TAG)
  })
})
