import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mirrorAvatarCleared, purgeAccountGraph } from "./index"
import { normalizeAccountId } from "./types"

const { mockDeleteGraphAccount, mockClearGraphAvatar } = vi.hoisted(() => ({
  mockDeleteGraphAccount: vi.fn(),
  mockClearGraphAvatar: vi.fn(),
}))

vi.mock("./neo4j", () => ({
  deleteGraphAccount: mockDeleteGraphAccount,
  clearGraphAvatar: mockClearGraphAvatar,
}))

const USER = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

describe("account graph events", () => {
  const original = process.env.DATA_BACKEND

  beforeEach(() => {
    vi.clearAllMocks()
  })
  afterEach(() => {
    restoreEnv("DATA_BACKEND", original)
  })

  it("does nothing in supabase mode", async () => {
    process.env.DATA_BACKEND = "supabase"
    await purgeAccountGraph(USER)
    await mirrorAvatarCleared(USER)
    expect(mockDeleteGraphAccount).not.toHaveBeenCalled()
    expect(mockClearGraphAvatar).not.toHaveBeenCalled()
  })

  it("reaches the graph in neo4j mode", async () => {
    process.env.DATA_BACKEND = "neo4j"
    await purgeAccountGraph(USER)
    await mirrorAvatarCleared(USER)
    expect(mockDeleteGraphAccount).toHaveBeenCalledWith(USER)
    expect(mockClearGraphAvatar).toHaveBeenCalledWith(USER)
  })
})

describe("normalizeAccountId", () => {
  it("lower-cases a UUID and rejects anything else", () => {
    expect(normalizeAccountId(USER.toUpperCase())).toBe(USER)
    expect(() => normalizeAccountId("gone")).toThrow("user id must be a UUID")
    expect(() => normalizeAccountId(`${USER}' OR 1=1`)).toThrow()
  })
})
