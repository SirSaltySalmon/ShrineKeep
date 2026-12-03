import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { DELETE, PATCH } from "./route"

const { mockCreateSupabaseServerClient, mockUpdate, mockDelete, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/stats/neo4j", () => ({
  updateGraphValuePointDate: mockUpdate,
  deleteGraphValuePoint: mockDelete,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

const POINT = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function signedIn(user: { id: string } | null) {
  const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
  const chain = { select: () => chain, eq: () => chain, maybeSingle }
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from: vi.fn(() => chain),
  })
}

function patch(pointId: string, body: unknown) {
  const request = new NextRequest(`http://localhost/api/data/stats/value-history/${pointId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
  return PATCH(request, { params: Promise.resolve({ pointId }) })
}

function del(pointId: string) {
  const request = new NextRequest(`http://localhost/api/data/stats/value-history/${pointId}`, { method: "DELETE" })
  return DELETE(request, { params: Promise.resolve({ pointId }) })
}

describe("/api/data/stats/value-history/[pointId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("is not served in supabase mode", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    expect((await patch(POINT, { recordedAt: "2026-01-01T00:00:00.000Z" })).status).toBe(404)
    expect((await del(POINT)).status).toBe(404)
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    expect((await patch(POINT, { recordedAt: "2026-01-01T00:00:00.000Z" })).status).toBe(401)
    expect((await del(POINT)).status).toBe(401)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("returns 400 for a point id that is not a uuid", async () => {
    signedIn({ id: "user-1" })
    const response = await patch("point-1", { recordedAt: "2026-01-01T00:00:00.000Z" })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid value point id" })
    expect((await del("point-1")).status).toBe(400)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it.each([
    ["not json"],
    [{}],
    [{ recordedAt: "" }],
    [{ recordedAt: 5 }],
    [{ recordedAt: "not a date" }],
    [{ recordedAt: "+010000-01-01T00:00:00Z" }],
  ])("PATCH returns 400 for a bad body (%j)", async (body) => {
    signedIn({ id: "user-1" })
    expect((await patch(POINT, body)).status).toBe(400)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("PATCH re-dates the point as the session user", async () => {
    signedIn({ id: "user-1" })
    mockUpdate.mockResolvedValue(true)
    const response = await patch(POINT, { recordedAt: "2026-01-01T01:00:00+01:00", userId: "someone-else" })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, changed: true })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockUpdate).toHaveBeenCalledWith("user-1", POINT, "2026-01-01T00:00:00.000Z")
  })

  it("DELETE removes the point as the session user, and reports a foreign point as unchanged", async () => {
    signedIn({ id: "user-1" })
    mockDelete.mockResolvedValue(false)
    const response = await del(POINT)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, changed: false })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockDelete).toHaveBeenCalledWith("user-1", POINT)
  })
})
