import { describe, expect, it, vi } from "vitest"

const server = vi.hoisted(() => ({ createSupabaseServerClient: vi.fn() }))
vi.mock("@/lib/supabase/server", () => server)

import { getRequestSession, readSessionUser, readTokenUser } from "./session"

const claims = (sub: unknown, email?: unknown) => ({ data: { claims: { sub, email } }, error: null })

describe("readSessionUser", () => {
  it("returns the id and email from verified claims without asking the Auth server", async () => {
    const auth = { getClaims: vi.fn().mockResolvedValue(claims("user-1", "a@example.test")), getUser: vi.fn() }
    expect(await readSessionUser(auth)).toEqual({ id: "user-1", email: "a@example.test" })
    expect(auth.getClaims).toHaveBeenCalledWith()
    expect(auth.getUser).not.toHaveBeenCalled()
  })

  it("gives a null email when the claims carry none", async () => {
    const auth = { getClaims: vi.fn().mockResolvedValue(claims("user-1")), getUser: vi.fn() }
    expect(await readSessionUser(auth)).toEqual({ id: "user-1", email: null })
  })

  it("is null with no session", async () => {
    const auth = { getClaims: vi.fn().mockResolvedValue({ data: null, error: null }), getUser: vi.fn() }
    expect(await readSessionUser(auth)).toBeNull()
  })

  it("is null on an error result, even if claims came back", async () => {
    const auth = {
      getClaims: vi.fn().mockResolvedValue({ data: { claims: { sub: "stale" } }, error: new Error("invalid") }),
      getUser: vi.fn(),
    }
    expect(await readSessionUser(auth)).toBeNull()
  })

  it("is null when the claims have no subject", async () => {
    const auth = { getClaims: vi.fn().mockResolvedValue(claims(undefined)), getUser: vi.fn() }
    expect(await readSessionUser(auth)).toBeNull()
  })

  it("is null instead of throwing when getClaims throws", async () => {
    const auth = { getClaims: vi.fn().mockRejectedValue(new Error("Unsupported alg")), getUser: vi.fn() }
    expect(await readSessionUser(auth)).toBeNull()
  })

  it("falls back to getUser when the client has no getClaims", async () => {
    const auth = {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-2", email: "b@example.test" } }, error: null }),
    }
    expect(await readSessionUser(auth)).toEqual({ id: "user-2", email: "b@example.test" })
    expect(auth.getUser).toHaveBeenCalledWith()
  })

  it("is null when the getUser fallback reports an error or throws", async () => {
    expect(
      await readSessionUser({
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: "x" } }, error: new Error("expired") }),
      })
    ).toBeNull()
    expect(
      await readSessionUser({ getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }) })
    ).toBeNull()
    expect(await readSessionUser({ getUser: vi.fn().mockRejectedValue(new Error("network")) })).toBeNull()
  })
})

describe("readTokenUser", () => {
  it("verifies the explicit token", async () => {
    const auth = { getClaims: vi.fn().mockResolvedValue(claims("user-3")), getUser: vi.fn() }
    expect(await readTokenUser(auth, "jwt")).toEqual({ id: "user-3", email: null })
    expect(auth.getClaims).toHaveBeenCalledWith("jwt")
  })

  it("passes the token to getUser when there is no getClaims", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-4" } }, error: null }) }
    expect(await readTokenUser(auth, "jwt")).toEqual({ id: "user-4", email: null })
    expect(auth.getUser).toHaveBeenCalledWith("jwt")
  })
})

describe("getRequestSession", () => {
  it("returns the request's client and its verified user", async () => {
    const supabase = { auth: { getClaims: vi.fn().mockResolvedValue(claims("user-5")), getUser: vi.fn() } }
    server.createSupabaseServerClient.mockResolvedValue(supabase)
    const session = await getRequestSession()
    expect(session.supabase).toBe(supabase)
    expect(session.user).toEqual({ id: "user-5", email: null })
    expect(supabase.auth.getUser).not.toHaveBeenCalled()
  })
})
