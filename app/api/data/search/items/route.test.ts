import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { SearchTermRejectedError } from "@/lib/data/search/postgrest-ilike"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockGetSearchData, reads } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetSearchData: vi.fn(),
  reads: { searchItems: vi.fn() },
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/search", async () => {
  const actual = await vi.importActual<typeof import("@/lib/data/search/postgrest-ilike")>(
    "@/lib/data/search/postgrest-ilike"
  )
  return { getSearchData: mockGetSearchData, SearchTermRejectedError: actual.SearchTermRejectedError }
})

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function request(query = ""): NextRequest {
  return new NextRequest(`http://localhost/api/data/search/items${query}`)
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("GET /api/data/search/items", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSearchData.mockReturnValue(reads)
  })

  it("returns 401 without a session and never queries", async () => {
    signedIn(null)
    const response = await GET(request("?q=ring"))
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(mockGetSearchData).not.toHaveBeenCalled()
  })

  it("rejects bad input before touching the session", async () => {
    const tooLong = await GET(request(`?q=${"a".repeat(1001)}`))
    expect(tooLong.status).toBe(400)
    const repeated = await GET(request("?q=a&q=b"))
    expect(repeated.status).toBe(400)
    expect(mockCreateSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("takes the user from the session, never from the request, and trims the term", async () => {
    signedIn({ id: USER })
    reads.searchItems.mockResolvedValue([{ id: "item-1" }])
    const response = await GET(request("?q=%20Ring%2550%20&userId=someone-else&user_id=someone-else"))
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual([{ id: "item-1" }])
    expect(reads.searchItems).toHaveBeenCalledWith(USER, "Ring%50")
  })

  it("loads everything without a term", async () => {
    signedIn({ id: USER })
    reads.searchItems.mockResolvedValue([])
    await GET(request())
    expect(reads.searchItems).toHaveBeenLastCalledWith(USER, "")
  })

  it("answers 400 for a term PostgREST would refuse", async () => {
    signedIn({ id: USER })
    reads.searchItems.mockRejectedValue(new SearchTermRejectedError("failed to parse logic tree"))
    const response = await GET(request("?q=a,b"))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid search" })
  })

  it("answers 400 when PostgREST itself refuses the term (supabase mode)", async () => {
    signedIn({ id: USER })
    reads.searchItems.mockRejectedValue({ code: "PGRST100", message: "failed to parse logic tree" })
    const response = await GET(request("?q=a,b"))
    expect(response.status).toBe(400)
  })

  it("answers 500 without leaking the error when the read fails", async () => {
    signedIn({ id: USER })
    reads.searchItems.mockRejectedValue(new Error("Neo4j: connection refused at 10.0.0.1"))
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const response = await GET(request("?q=ring"))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to search items" })
    spy.mockRestore()
  })
})
