import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const getUser = vi.fn()
const createSupabaseServerClient = vi.fn(async () => ({ auth: { getUser } }))
const assertSandboxNotExpired = vi.fn()

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: () => createSupabaseServerClient() }))
vi.mock("@/lib/judge/sandbox", () => ({
  assertSandboxNotExpired: (...args: unknown[]) => assertSandboxNotExpired(...args),
}))

import { requireMutableUser, WRITES_FROZEN_MESSAGE } from "./require-mutable-user"

describe("requireMutableUser", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getUser.mockResolvedValue({ data: { user: { id: "user-1" } } })
    assertSandboxNotExpired.mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("answers 503 with a clear message while WRITES_FROZEN=true, before any session lookup", async () => {
    vi.stubEnv("WRITES_FROZEN", "true")
    const result = await requireMutableUser()
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.response.status).toBe(503)
    expect(result.response.headers.get("Retry-After")).toBe("300")
    await expect(result.response.json()).resolves.toEqual({ error: WRITES_FROZEN_MESSAGE, code: "writes_frozen" })
    expect(createSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("accepts the flag in any case and with surrounding spaces", async () => {
    vi.stubEnv("WRITES_FROZEN", " TRUE ")
    const result = await requireMutableUser()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.response.status).toBe(503)
  })

  it("lets writes through when the flag is unset or anything but true", async () => {
    for (const value of [undefined, "", "false", "1"]) {
      if (value === undefined) vi.stubEnv("WRITES_FROZEN", undefined as unknown as string)
      else vi.stubEnv("WRITES_FROZEN", value)
      const result = await requireMutableUser()
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.user.id).toBe("user-1")
    }
  })

  it("still answers 401 without a session", async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    const result = await requireMutableUser()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.response.status).toBe(401)
  })
})
