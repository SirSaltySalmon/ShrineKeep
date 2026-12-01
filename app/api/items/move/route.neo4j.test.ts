import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockMoveGraphItems, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockMoveGraphItems: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/item-move/neo4j", () => ({
  moveGraphItems: mockMoveGraphItems,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

vi.mock("@/lib/monitoring/sentry", () => ({
  startRouteSpan: async (_name: string, _op: string, _attrs: unknown, callback: () => unknown) => callback(),
}))

const ITEM = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const OTHER_ITEM = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e"
const TARGET = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/items/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function signedIn(user: { id: string } | null) {
  // Only the session's sandbox check (on `users`) may reach Postgres; item data must come from the graph.
  const from = vi.fn((table: string) => {
    throw new Error(`neo4j mode must not query ${table} in Postgres`)
  })
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from,
  })
  return from
}

describe("POST /api/items/move in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await POST(makeRequest({ itemId: ITEM, targetBoxId: null }) as any)
    expect(response.status).toBe(401)
    expect(mockMoveGraphItems).not.toHaveBeenCalled()
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })

  it.each([
    [{ itemId: "item-1", targetBoxId: null }, "Invalid item id"],
    [{ itemIds: [ITEM, "nope"], targetBoxId: TARGET }, "Invalid item id"],
    [{ itemIds: [ITEM, 42], targetBoxId: TARGET }, "Invalid item id"],
    [{ itemId: ITEM, targetBoxId: "not-a-uuid" }, "Invalid box id"],
    [{ itemId: ITEM, targetBoxId: "" }, "Invalid box id"],
  ])("returns 400 for ids that are not uuids (%j)", async (body, error) => {
    signedIn({ id: "user-1" })
    const response = await POST(makeRequest(body) as any)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error })
    expect(mockMoveGraphItems).not.toHaveBeenCalled()
  })

  it("moves through the graph with the session user, not one from the body", async () => {
    const from = signedIn({ id: "user-1" })
    mockMoveGraphItems.mockResolvedValue({ movedCount: 2 })
    const response = await POST(
      makeRequest({ itemIds: [ITEM, OTHER_ITEM], targetBoxId: TARGET, userId: "someone-else" }) as any
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, movedCount: 2 })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockEnsureGraphUser.mock.invocationCallOrder[0]).toBeLessThan(mockMoveGraphItems.mock.invocationCallOrder[0])
    expect(mockMoveGraphItems).toHaveBeenCalledWith("user-1", [ITEM, OTHER_ITEM], TARGET)
    expect(from.mock.calls.map((call) => call[0]).filter((table) => table !== "users")).toEqual([])
  })

  it("moves to the root when the target is null", async () => {
    signedIn({ id: "user-1" })
    mockMoveGraphItems.mockResolvedValue({ movedCount: 1 })
    const response = await POST(makeRequest({ itemId: ITEM, targetBoxId: null }) as any)
    expect(response.status).toBe(200)
    expect(mockMoveGraphItems).toHaveBeenCalledWith("user-1", [ITEM], null)
  })

  it("maps a graph privacy_conflict to HTTP 409", async () => {
    signedIn({ id: "user-1" })
    const { GraphDomainError } = await import("@/lib/graph/tx")
    mockMoveGraphItems.mockRejectedValue(new GraphDomainError("privacy_conflict"))
    const response = await POST(makeRequest({ itemId: ITEM, targetBoxId: TARGET }) as any)
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ code: "privacy_conflict" })
  })

  it("passes ownership errors through as the Supabase path does", async () => {
    signedIn({ id: "user-1" })
    mockMoveGraphItems.mockRejectedValue(new Error("Some items not found or do not belong to user"))
    const response = await POST(makeRequest({ itemIds: [ITEM, OTHER_ITEM], targetBoxId: TARGET }) as any)
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Some items not found or do not belong to user" })
  })
})
