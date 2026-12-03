import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockReadRows, mockWriteRows, mockFrom } = vi.hoisted(() => ({
  mockReadRows: vi.fn(),
  mockWriteRows: vi.fn(),
  mockFrom: vi.fn(),
}))

vi.mock("./tx", () => ({ readRows: mockReadRows, writeRows: mockWriteRows }))
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: () => ({ from: mockFrom }) }))

import {
  GraphProfileMissingError,
  KNOWN_TTL_MS,
  MISSING_TTL_MS,
  ensureGraphUser,
  forgetEnsuredGraphUser,
  resetEnsuredGraphUsers,
} from "./ensure-user"

const USER = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

/** Postgres answers for `users`, `user_settings` and `public_profiles`. */
function postgres(user: Record<string, unknown> | null) {
  mockFrom.mockImplementation((table: string) => {
    const data = table === "users" ? user : null
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data, error: null }) }
    return chain
  })
}

const PROFILE = {
  id: USER,
  username: "someone",
  name: "Someone",
  is_sandbox: false,
  sharing_revision: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
}

describe("ensureGraphUser", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"))
    resetEnsuredGraphUsers()
    mockReadRows.mockReset()
    mockWriteRows.mockReset().mockResolvedValue([])
    mockFrom.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("trusts a known id for about ten minutes, then looks it up again without touching Postgres", async () => {
    mockReadRows.mockResolvedValue([{ id: USER }])
    await ensureGraphUser(USER)
    await ensureGraphUser(USER)
    expect(mockReadRows).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(KNOWN_TTL_MS - 1)
    await ensureGraphUser(USER)
    expect(mockReadRows).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2)
    await ensureGraphUser(USER)
    expect(mockReadRows).toHaveBeenCalledTimes(2)
    expect(mockFrom).not.toHaveBeenCalled()
    expect(mockWriteRows).not.toHaveBeenCalled()
  })

  it("recreates a node purged elsewhere once the known entry expired", async () => {
    mockReadRows.mockResolvedValueOnce([{ id: USER }]).mockResolvedValueOnce([])
    postgres(PROFILE)
    await ensureGraphUser(USER)
    vi.advanceTimersByTime(KNOWN_TTL_MS + 1)
    await ensureGraphUser(USER)
    expect(mockWriteRows).toHaveBeenCalledTimes(1)
  })

  it("remembers an id with no account for about a minute", async () => {
    mockReadRows.mockResolvedValue([])
    postgres(null)
    await expect(ensureGraphUser(USER)).rejects.toBeInstanceOf(GraphProfileMissingError)
    expect(mockReadRows).toHaveBeenCalledTimes(1)
    expect(mockFrom).toHaveBeenCalledTimes(3)

    // Within the window: no graph read, no Postgres reads, still "not found".
    vi.advanceTimersByTime(MISSING_TTL_MS - 1)
    await expect(ensureGraphUser(USER)).rejects.toBeInstanceOf(GraphProfileMissingError)
    expect(mockReadRows).toHaveBeenCalledTimes(1)
    expect(mockFrom).toHaveBeenCalledTimes(3)

    // After it: asked again.
    vi.advanceTimersByTime(2)
    await expect(ensureGraphUser(USER)).rejects.toBeInstanceOf(GraphProfileMissingError)
    expect(mockReadRows).toHaveBeenCalledTimes(2)
    expect(mockFrom).toHaveBeenCalledTimes(6)
    expect(mockWriteRows).not.toHaveBeenCalled()
  })

  it("does not cache a failed Postgres read as a missing account", async () => {
    mockReadRows.mockResolvedValue([])
    mockFrom.mockImplementation(() => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: null, error: new Error("pg down") }),
      }
      return chain
    })
    await expect(ensureGraphUser(USER)).rejects.toThrow("pg down")
    await expect(ensureGraphUser(USER)).rejects.toThrow("pg down")
    expect(mockReadRows).toHaveBeenCalledTimes(2)
  })

  it("forgetting a user clears the negative entry too", async () => {
    mockReadRows.mockResolvedValue([])
    postgres(null)
    await expect(ensureGraphUser(USER)).rejects.toBeInstanceOf(GraphProfileMissingError)
    forgetEnsuredGraphUser(USER)
    postgres(PROFILE)
    await ensureGraphUser(USER)
    expect(mockWriteRows).toHaveBeenCalledTimes(1)
  })

  it("with create: false never creates a node, even for an existing account", async () => {
    mockReadRows.mockResolvedValue([])
    postgres(PROFILE)
    await ensureGraphUser(USER, { create: false })
    expect(mockWriteRows).not.toHaveBeenCalled()
    expect(mockFrom).not.toHaveBeenCalled()
    // Not cached as known: the signed-in owner's own request can still create it.
    await ensureGraphUser(USER)
    expect(mockWriteRows).toHaveBeenCalledTimes(1)
  })

  it("with create: false answers a cached missing account as not found, without throwing", async () => {
    mockReadRows.mockResolvedValue([])
    postgres(null)
    await expect(ensureGraphUser(USER)).rejects.toBeInstanceOf(GraphProfileMissingError)
    await expect(ensureGraphUser(USER, { create: false })).resolves.toBeUndefined()
    expect(mockReadRows).toHaveBeenCalledTimes(1)
    expect(mockWriteRows).not.toHaveBeenCalled()
  })

  it("with create: false still trusts an existing node", async () => {
    mockReadRows.mockResolvedValue([{ id: USER }])
    await ensureGraphUser(USER, { create: false })
    await ensureGraphUser(USER)
    expect(mockReadRows).toHaveBeenCalledTimes(1)
  })
})
