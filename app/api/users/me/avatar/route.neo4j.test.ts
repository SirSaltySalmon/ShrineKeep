import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextResponse } from "next/server"
import { DELETE } from "./route"

const { mockRequireMutableUser, mockCreateSupabaseServiceClient, mockEnsureGraphUser, mockMirrorAvatarCleared } =
  vi.hoisted(() => ({
    mockRequireMutableUser: vi.fn(),
    mockCreateSupabaseServiceClient: vi.fn(),
    mockEnsureGraphUser: vi.fn(),
    mockMirrorAvatarCleared: vi.fn(),
  }))

vi.mock("@/lib/judge/require-mutable-user", () => ({ requireMutableUser: mockRequireMutableUser }))
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateSupabaseServiceClient }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/data/account", () => ({ mirrorAvatarCleared: mockMirrorAvatarCleared }))

const USER = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function updateClient(error: unknown) {
  const update = vi.fn((_values: Record<string, unknown>) => ({ eq: vi.fn().mockResolvedValue({ error }) }))
  return { client: { from: vi.fn(() => ({ update })) }, update }
}

describe("DELETE /api/users/me/avatar (neo4j mode)", () => {
  const original = process.env.DATA_BACKEND

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.DATA_BACKEND = "neo4j"
    mockCreateSupabaseServiceClient.mockReturnValue(updateClient(null).client)
    mockEnsureGraphUser.mockResolvedValue(undefined)
    mockMirrorAvatarCleared.mockResolvedValue(undefined)
  })
  afterEach(() => {
    if (original === undefined) delete process.env.DATA_BACKEND
    else process.env.DATA_BACKEND = original
    vi.restoreAllMocks()
  })

  it("401s without a session and never reaches the graph", async () => {
    mockRequireMutableUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    })
    const response = await DELETE()
    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(mockMirrorAvatarCleared).not.toHaveBeenCalled()
  })

  it("clears Postgres and the session user's graph node", async () => {
    const users = updateClient(null)
    mockRequireMutableUser.mockResolvedValue({ ok: true, supabase: users.client, user: { id: USER } })
    const response = await DELETE()
    expect(response.status).toBe(200)
    expect(users.update).toHaveBeenCalledWith(expect.objectContaining({ avatar_url: null }))
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockMirrorAvatarCleared).toHaveBeenCalledWith(USER)
  })

  it("does not touch the graph when Postgres refused the update", async () => {
    const users = updateClient({ code: "42501", message: "denied" })
    mockRequireMutableUser.mockResolvedValue({ ok: true, supabase: users.client, user: { id: USER } })
    const response = await DELETE()
    expect(response.status).toBe(500)
    expect(mockMirrorAvatarCleared).not.toHaveBeenCalled()
  })

  it("stops before the graph when the profile detach fails", async () => {
    mockCreateSupabaseServiceClient.mockReturnValue(updateClient({ message: "profile denied" }).client)
    const users = updateClient(null)
    mockRequireMutableUser.mockResolvedValue({ ok: true, supabase: users.client, user: { id: USER } })
    const response = await DELETE()
    expect(response.status).toBe(500)
    expect(users.update).not.toHaveBeenCalled()
    expect(mockMirrorAvatarCleared).not.toHaveBeenCalled()
  })

  it("500s when the graph mirror fails, so the client retries", async () => {
    mockRequireMutableUser.mockResolvedValue({ ok: true, supabase: updateClient(null).client, user: { id: USER } })
    mockMirrorAvatarCleared.mockRejectedValue(new Error("graph down"))
    const response = await DELETE()
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to remove avatar" })
  })
})
