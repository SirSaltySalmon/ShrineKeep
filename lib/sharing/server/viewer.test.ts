import { describe, expect, it, vi } from "vitest"
import { GUEST_VIEWER } from "../contracts"
import { publishedViewerOrGuest, resolvePublishedViewer } from "./viewer"

describe("verified public viewer", () => {
  it("allows a genuine guest without auth calls", async () => {
    const auth = { getUser: vi.fn() }
    expect(await resolvePublishedViewer(auth, null, false)).toEqual({ ok: true, data: GUEST_VIEWER })
    expect(auth.getUser).not.toHaveBeenCalled()
  })
  it("treats expired or invalid cookies as guests on published reads", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error("expired") }) }
    expect(await resolvePublishedViewer(auth, null, true)).toEqual({ ok: true, data: GUEST_VIEWER })
  })
  it("verifies explicit bearer token rather than treating it as a guest", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "verified" } }, error: null }) }
    expect(await resolvePublishedViewer(auth, "Bearer signed-token", false)).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "verified" },
    })
    expect(auth.getUser).toHaveBeenCalledWith("signed-token")
  })
  it("denies malformed authorization even with cookies present", async () => {
    const auth = { getUser: vi.fn() }
    expect((await resolvePublishedViewer(auth, "Basic credentials", true)).ok).toBe(false)
    expect(auth.getUser).not.toHaveBeenCalled()
  })
  it("does not trust a user id when auth reports an error", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "stale" } }, error: new Error("failed") }) }
    expect(await resolvePublishedViewer(auth, null, true)).toEqual({ ok: true, data: GUEST_VIEWER })
  })
  it("keeps failed bearer credentials as authentication errors for JSON clients", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error("expired") }) }
    expect(await resolvePublishedViewer(auth, "Bearer stale", false)).toEqual({
      ok: false,
      error: { code: "authentication_required", status: 401 },
    })
  })
  it("lets HTML published surfaces continue as guest after a bearer failure", () => {
    expect(publishedViewerOrGuest({ ok: false, error: { code: "authentication_required", status: 401 } })).toEqual(
      GUEST_VIEWER
    )
  })
})

describe("local verification for read paths", () => {
  const verified = (sub: string) => vi.fn().mockResolvedValue({ data: { claims: { sub } }, error: null })
  const local = { verify: "local" } as const

  it("verifies a bearer token with getClaims and never asks the Auth server", async () => {
    const auth = { getUser: vi.fn(), getClaims: verified("reader") }
    expect(await resolvePublishedViewer(auth, "Bearer signed-token", false, local)).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "reader" },
    })
    expect(auth.getClaims).toHaveBeenCalledWith("signed-token")
    expect(auth.getUser).not.toHaveBeenCalled()
  })
  it("denies a bearer token that fails or throws in getClaims", async () => {
    const failing = {
      getUser: vi.fn(),
      getClaims: vi.fn().mockResolvedValue({ data: null, error: new Error("invalid") }),
    }
    const throwing = { getUser: vi.fn(), getClaims: vi.fn().mockRejectedValue(new Error("jwt expired")) }
    expect(await resolvePublishedViewer(failing, "Bearer bad", false, local)).toEqual({
      ok: false,
      error: { code: "authentication_required", status: 401 },
    })
    expect(await resolvePublishedViewer(throwing, "Bearer old", true, local)).toEqual({
      ok: false,
      error: { code: "authentication_required", status: 401 },
    })
  })
  it("still denies malformed authorization without any auth call", async () => {
    const auth = { getUser: vi.fn(), getClaims: vi.fn() }
    expect((await resolvePublishedViewer(auth, "Basic credentials", true, local)).ok).toBe(false)
    expect(auth.getClaims).not.toHaveBeenCalled()
  })
  it("verifies a cookie session with getClaims", async () => {
    const auth = { getUser: vi.fn(), getClaims: verified("cookie-user") }
    expect(await resolvePublishedViewer(auth, null, true, local)).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "cookie-user" },
    })
    expect(auth.getClaims).toHaveBeenCalledWith()
    expect(auth.getUser).not.toHaveBeenCalled()
  })
  it("treats a cookie session that fails or throws as a guest", async () => {
    const empty = { getUser: vi.fn(), getClaims: vi.fn().mockResolvedValue({ data: null, error: null }) }
    const throwing = { getUser: vi.fn(), getClaims: vi.fn().mockRejectedValue(new Error("unsupported alg")) }
    expect(await resolvePublishedViewer(empty, null, true, local)).toEqual({ ok: true, data: GUEST_VIEWER })
    expect(await resolvePublishedViewer(throwing, null, true, local)).toEqual({ ok: true, data: GUEST_VIEWER })
  })
  it("allows a genuine guest without auth calls", async () => {
    const auth = { getUser: vi.fn(), getClaims: vi.fn() }
    expect(await resolvePublishedViewer(auth, null, false, local)).toEqual({ ok: true, data: GUEST_VIEWER })
    expect(auth.getClaims).not.toHaveBeenCalled()
  })
  it("falls back to getUser when the client has no getClaims", async () => {
    const auth = { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "verified" } }, error: null }) }
    expect(await resolvePublishedViewer(auth, "Bearer signed-token", false, local)).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "verified" },
    })
    expect(auth.getUser).toHaveBeenCalledWith("signed-token")
  })
  it("keeps the Auth-server check by default even when getClaims exists", async () => {
    const auth = {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: "server" } }, error: null }),
      getClaims: verified("local"),
    }
    expect(await resolvePublishedViewer(auth, null, true)).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "server" },
    })
    expect(await resolvePublishedViewer(auth, "Bearer t", false, { verify: "auth-server" })).toEqual({
      ok: true,
      data: { kind: "authenticated", userId: "server" },
    })
    expect(auth.getClaims).not.toHaveBeenCalled()
  })
})
