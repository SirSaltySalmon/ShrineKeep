import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { PATCH } from "./route"

const { mockCreateSupabaseServerClient, mockUpdateGraphBoxIdentity, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockUpdateGraphBoxIdentity: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/boxes/neo4j", () => ({
  updateGraphBoxIdentity: mockUpdateGraphBoxIdentity,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

const BOX = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

function patch(boxId: string, body: unknown) {
  const request = new NextRequest(`http://localhost/api/data/boxes/${boxId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
  return PATCH(request, { params: Promise.resolve({ boxId }) })
}

describe("PATCH /api/data/boxes/[boxId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("is not served in supabase mode", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const response = await patch(BOX, { name: "A" })
    expect(response.status).toBe(404)
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await patch(BOX, { name: "A" })
    expect(response.status).toBe(401)
    expect(mockUpdateGraphBoxIdentity).not.toHaveBeenCalled()
  })

  it("returns 400 for a box id that is not a uuid", async () => {
    signedIn({ id: "user-1" })
    const response = await patch("box-1", { name: "A" })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid box id" })
  })

  it.each([["not json"], [{ description: "x" }], [{ name: "   " }], [{ name: "A", description: 3 }]])(
    "returns 400 for a bad body (%j)",
    async (body) => {
      signedIn({ id: "user-1" })
      const response = await patch(BOX, body)
      expect(response.status).toBe(400)
      expect(mockUpdateGraphBoxIdentity).not.toHaveBeenCalled()
    }
  )

  it("updates the session user's box", async () => {
    signedIn({ id: "user-1" })
    mockUpdateGraphBoxIdentity.mockResolvedValue(true)
    const response = await patch(BOX, { name: "Cards", description: null })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, updated: true })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockUpdateGraphBoxIdentity).toHaveBeenCalledWith("user-1", BOX, { name: "Cards", description: null })
  })
})
