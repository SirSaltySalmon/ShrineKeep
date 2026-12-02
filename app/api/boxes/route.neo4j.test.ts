import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockCreateGraphBoxes, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockCreateGraphBoxes: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/boxes/neo4j", () => ({
  createGraphBoxes: mockCreateGraphBoxes,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

const PARENT = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/boxes", {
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

describe("POST /api/boxes in neo4j mode", () => {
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
    const response = await POST(makeRequest({ name: "Root" }) as any)
    expect(response.status).toBe(401)
    expect(mockCreateGraphBoxes).not.toHaveBeenCalled()
  })

  it("returns 400 for a parent id that is not a uuid", async () => {
    signedIn({ id: "user-1" })
    const response = await POST(makeRequest({ name: "Child", parent_box_id: "not-a-uuid" }) as any)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid box id" })
    expect(mockCreateGraphBoxes).not.toHaveBeenCalled()
  })

  it("creates through the graph with the session user, keeping the response shape", async () => {
    signedIn({ id: "user-1" })
    mockCreateGraphBoxes.mockResolvedValue(["box-1"])
    const response = await POST(makeRequest({ name: "  Child ", description: " ", parent_box_id: PARENT }) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, boxId: "box-1" })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockCreateGraphBoxes).toHaveBeenCalledWith("user-1", [
      { name: "Child", description: null, parent_box_id: PARENT, position: 0 },
    ])
  })

  it("returns batch ids", async () => {
    signedIn({ id: "user-1" })
    mockCreateGraphBoxes.mockResolvedValue(["box-1", "box-2"])
    const response = await POST(makeRequest({ boxes: [{ name: "A" }, { name: "B", position: 3 }] }) as any)
    await expect(response.json()).resolves.toEqual({ success: true, boxIds: ["box-1", "box-2"] })
  })

  it("reports a foreign parent as the Supabase path does", async () => {
    signedIn({ id: "user-1" })
    mockCreateGraphBoxes.mockRejectedValue(new Error("Some parent boxes not found or do not belong to user"))
    const response = await POST(makeRequest({ name: "Child", parent_box_id: PARENT }) as any)
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Some parent boxes not found or do not belong to user" })
  })
})
