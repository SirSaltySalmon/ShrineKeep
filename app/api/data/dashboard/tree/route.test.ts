import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockGetDashboardData, reads } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetDashboardData: vi.fn(),
  reads: { loadBoxTree: vi.fn() },
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/dashboard", () => ({
  getDashboardData: mockGetDashboardData,
}))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const OTHER = "99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function request(query = ""): NextRequest {
  return new NextRequest(`http://localhost/api/data/dashboard/tree${query}`)
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("GET /api/data/dashboard/tree", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDashboardData.mockReturnValue(reads)
  })

  it("returns 401 without a session and never reads", async () => {
    signedIn(null)
    const response = await GET(request())
    expect(response.status).toBe(401)
    expect(reads.loadBoxTree).not.toHaveBeenCalled()
  })

  it("returns every box with the revision, not cached", async () => {
    signedIn({ id: USER })
    const boxes = [{ id: "box-1", parent_box_id: null, name: "Cards" }]
    reads.loadBoxTree.mockResolvedValue({ status: "ok", revision: "12", boxes })
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual({ tree: { revision: "12", boxes } })
    expect(reads.loadBoxTree).toHaveBeenCalledWith(USER, null)
  })

  it("says too large past the cap", async () => {
    signedIn({ id: USER })
    reads.loadBoxTree.mockResolvedValue({ status: "too-large" })
    await expect((await GET(request())).json()).resolves.toEqual({ tooLarge: true })
  })

  it("passes the held revision on and says unchanged", async () => {
    signedIn({ id: USER })
    reads.loadBoxTree.mockResolvedValue({ status: "unchanged" })
    await expect((await GET(request("?have=12"))).json()).resolves.toEqual({ unchanged: true })
    expect(reads.loadBoxTree).toHaveBeenCalledWith(USER, "12")
  })

  it("ignores a revision that is not one", async () => {
    signedIn({ id: USER })
    reads.loadBoxTree.mockResolvedValue({ status: "ok", revision: "3", boxes: [] })
    await GET(request("?have=1%20OR%201=1"))
    expect(reads.loadBoxTree).toHaveBeenCalledWith(USER, null)
  })

  it("takes the user from the session, never from the request", async () => {
    signedIn({ id: USER })
    reads.loadBoxTree.mockResolvedValue({ status: "ok", revision: "3", boxes: [] })
    await GET(request(`?user=${OTHER}&userId=${OTHER}`))
    expect(reads.loadBoxTree).toHaveBeenCalledWith(USER, null)
  })

  it("answers 500 when the read fails", async () => {
    signedIn({ id: USER })
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    reads.loadBoxTree.mockRejectedValue(new Error("down"))
    const response = await GET(request())
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to load tree" })
  })
})
