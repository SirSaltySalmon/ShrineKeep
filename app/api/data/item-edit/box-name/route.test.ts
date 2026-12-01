import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockGetGraphOwnedBoxName, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetGraphOwnedBoxName: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: mockCreateSupabaseServerClient }))
vi.mock("@/lib/data/item-edit/neo4j", () => ({ getGraphOwnedBoxName: mockGetGraphOwnedBoxName }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))

const BOX = "11111111-2222-4333-8444-555555555555"
const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function request(query: string): NextRequest {
  return new NextRequest(`http://localhost/api/data/item-edit/box-name${query}`)
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("GET /api/data/item-edit/box-name", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
  })
  afterEach(() => vi.unstubAllEnvs())

  it("is not served in supabase mode", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const response = await GET(request(`?box=${BOX}`))
    expect(response.status).toBe(404)
    expect(mockCreateSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("returns 401 without a session and never queries", async () => {
    signedIn(null)
    const response = await GET(request(`?box=${BOX}`))
    expect(response.status).toBe(401)
    expect(mockGetGraphOwnedBoxName).not.toHaveBeenCalled()
  })

  it("rejects box ids that are not UUIDs", async () => {
    signedIn({ id: USER })
    for (const query of ["", "?box=", "?box=1%20OR%201=1"]) {
      const response = await GET(request(query))
      expect(response.status).toBe(400)
    }
    expect(mockGetGraphOwnedBoxName).not.toHaveBeenCalled()
  })

  it("reads for the session's user, never one from the request", async () => {
    signedIn({ id: USER })
    mockGetGraphOwnedBoxName.mockResolvedValue("Shelf")
    const response = await GET(request(`?box=${BOX}&userId=someone-else`))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ name: "Shelf" })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockGetGraphOwnedBoxName).toHaveBeenCalledWith(USER, BOX)
  })

  it("answers 500 when the graph read fails", async () => {
    signedIn({ id: USER })
    mockGetGraphOwnedBoxName.mockRejectedValue(new Error("down"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    const response = await GET(request(`?box=${BOX}`))
    expect(response.status).toBe(500)
  })
})
