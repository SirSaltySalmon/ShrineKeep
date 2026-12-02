import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockMoveGraphBoxes, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockMoveGraphBoxes: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/boxes/neo4j", () => ({
  moveGraphBoxes: mockMoveGraphBoxes,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

vi.mock("@/lib/monitoring/sentry", () => ({
  startRouteSpan: async (_name: string, _op: string, _attrs: unknown, callback: () => unknown) => callback(),
}))

const BOX = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const TARGET = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/boxes/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("POST /api/boxes/move in neo4j mode", () => {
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
    const response = await POST(makeRequest({ boxId: BOX, targetParentBoxId: null }) as any)
    expect(response.status).toBe(401)
    expect(mockMoveGraphBoxes).not.toHaveBeenCalled()
  })

  it.each([
    [{ boxId: "box-1", targetParentBoxId: null }],
    [{ boxIds: [BOX, "nope"], targetParentBoxId: TARGET }],
    [{ boxId: BOX, targetParentBoxId: "not-a-uuid" }],
  ])("returns 400 for ids that are not uuids (%j)", async (body) => {
    signedIn({ id: "user-1" })
    const response = await POST(makeRequest(body) as any)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid box id" })
    expect(mockMoveGraphBoxes).not.toHaveBeenCalled()
  })

  it("moves through the graph with the session user", async () => {
    signedIn({ id: "user-1" })
    mockMoveGraphBoxes.mockResolvedValue({ movedCount: 1 })
    const response = await POST(makeRequest({ boxIds: [BOX], targetParentBoxId: TARGET }) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, movedCount: 1 })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockMoveGraphBoxes).toHaveBeenCalledWith("user-1", [BOX], TARGET)
  })

  it("passes cycle errors through as the Supabase path does", async () => {
    signedIn({ id: "user-1" })
    mockMoveGraphBoxes.mockRejectedValue(new Error(`Cannot move box ${BOX} into its own descendant`))
    const response = await POST(makeRequest({ boxId: BOX, targetParentBoxId: TARGET }) as any)
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: `Cannot move box ${BOX} into its own descendant` })
  })
})
