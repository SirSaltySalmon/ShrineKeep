import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockGetGraphPickerLevel, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetGraphPickerLevel: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/boxes/neo4j", () => ({
  getGraphPickerLevel: mockGetGraphPickerLevel,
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

const get = (query = "") => GET(new NextRequest(`http://localhost/api/data/boxes/picker${query}`))

describe("GET /api/data/boxes/picker", () => {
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
    const response = await get()
    expect(response.status).toBe(404)
    expect(mockCreateSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await get()
    expect(response.status).toBe(401)
    expect(mockGetGraphPickerLevel).not.toHaveBeenCalled()
  })

  it("returns 400 for a box id that is not a uuid", async () => {
    signedIn({ id: "user-1" })
    const response = await get("?boxId=nope")
    expect(response.status).toBe(400)
    expect(mockGetGraphPickerLevel).not.toHaveBeenCalled()
  })

  it("reads the top level for the session user", async () => {
    signedIn({ id: "user-1" })
    mockGetGraphPickerLevel.mockResolvedValue({ currentBox: null, childBoxes: [] })
    const response = await get()
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ currentBox: null, childBoxes: [] })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockGetGraphPickerLevel).toHaveBeenCalledWith("user-1", null)
  })

  it("reads one box's level", async () => {
    signedIn({ id: "user-1" })
    mockGetGraphPickerLevel.mockResolvedValue({ currentBox: { id: BOX }, childBoxes: [] })
    const response = await get(`?boxId=${BOX}`)
    expect(response.status).toBe(200)
    expect(mockGetGraphPickerLevel).toHaveBeenCalledWith("user-1", BOX)
  })
})
