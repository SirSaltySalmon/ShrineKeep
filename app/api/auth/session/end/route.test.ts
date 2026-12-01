import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockSignOut } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockSignOut: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/judge/session-response", async () => {
  const { NextResponse } = await import("next/server")
  return {
    redirectWithCookies: (request: NextRequest, pathname: string) => ({
      response: NextResponse.redirect(new URL(pathname, request.url)),
      supabase: { auth: { signOut: mockSignOut } },
    }),
  }
})

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function session(user: { id: string } | null, row: { data: unknown; error: unknown } = { data: null, error: null }) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => row }) }) }),
  })
}

function request() {
  return new NextRequest("http://localhost/api/auth/session/end", {
    headers: { cookie: "sb-abc-auth-token.0=part0; sb-abc-auth-token.1=part1; theme=dark" },
  })
}

function clearedCookies(response: Response): string[] {
  return response.headers
    .getSetCookie()
    .filter((line) => /Max-Age=0/i.test(line))
    .map((line) => line.split("=")[0])
}

describe("GET /api/auth/session/end", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSignOut.mockResolvedValue({ error: null })
  })

  it("leaves an intact account signed in and sends it back to the dashboard", async () => {
    session({ id: USER }, { data: { id: USER }, error: null })
    const response = await GET(request())
    expect(response.headers.get("location")).toBe("http://localhost/dashboard")
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(clearedCookies(response)).toEqual([])
  })

  it("removes the session of an account whose profile is gone", async () => {
    session({ id: USER }, { data: null, error: null })
    const response = await GET(request())
    expect(response.headers.get("location")).toBe("http://localhost/auth/account-removed")
    expect(mockSignOut).toHaveBeenCalledWith({ scope: "local" })
    expect(clearedCookies(response).sort()).toEqual(["sb-abc-auth-token.0", "sb-abc-auth-token.1"])
  })

  it("removes the session the Auth server no longer recognises", async () => {
    session(null)
    const response = await GET(request())
    expect(response.headers.get("location")).toBe("http://localhost/auth/account-removed")
    expect(clearedCookies(response)).toHaveLength(2)
  })

  it("still clears the cookies when the sign-out call fails", async () => {
    session(null)
    mockSignOut.mockRejectedValue(new Error("user not found"))
    const response = await GET(request())
    expect(response.headers.get("location")).toBe("http://localhost/auth/account-removed")
    expect(clearedCookies(response)).toHaveLength(2)
  })

  it("signs nobody out, and redirects nowhere, when the profile read fails", async () => {
    session({ id: USER }, { data: null, error: { message: "connection refused" } })
    const response = await GET(request())
    expect(response.status).toBe(503)
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(clearedCookies(response)).toEqual([])
  })
})
