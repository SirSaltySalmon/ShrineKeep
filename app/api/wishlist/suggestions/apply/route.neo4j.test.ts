import { NextResponse } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockRequireMutableUser, mockListGraphItemUpdatedAt, mockEnsureGraphUser, mockApplyItemPatch, from } =
  vi.hoisted(() => ({
    mockRequireMutableUser: vi.fn(),
    mockListGraphItemUpdatedAt: vi.fn(),
    mockEnsureGraphUser: vi.fn(),
    mockApplyItemPatch: vi.fn(),
    from: vi.fn(),
  }))

vi.mock("@/lib/judge/require-mutable-user", () => ({ requireMutableUser: mockRequireMutableUser }))
vi.mock("@/lib/data/item-edit/neo4j", () => ({ listGraphItemUpdatedAt: mockListGraphItemUpdatedAt }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/api/patch-item", () => ({ applyItemPatch: mockApplyItemPatch }))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const ITEM = "11111111-2222-4333-8444-555555555555"

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/wishlist/suggestions/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as never
}

function signedIn() {
  // `from` must never be used in neo4j mode: the items live in the graph.
  mockRequireMutableUser.mockResolvedValue({ ok: true, user: { id: USER }, supabase: { from } })
}

describe("POST /api/wishlist/suggestions/apply in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
  })
  afterEach(() => vi.unstubAllEnvs())

  it("returns the session's 401 without reading", async () => {
    mockRequireMutableUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    })
    const response = await POST(makeRequest({ changes: [] }))
    expect(response.status).toBe(401)
    expect(mockListGraphItemUpdatedAt).not.toHaveBeenCalled()
  })

  it("rejects item ids that are not UUIDs", async () => {
    signedIn()
    const response = await POST(
      makeRequest({ changes: [{ id: "item-1", expected_updated_at: "v1", expected_price: 5 }] })
    )
    expect(response.status).toBe(400)
    expect(mockListGraphItemUpdatedAt).not.toHaveBeenCalled()
    expect(mockApplyItemPatch).not.toHaveBeenCalled()
  })

  it("answers 404 when an item is not the user's", async () => {
    signedIn()
    mockListGraphItemUpdatedAt.mockResolvedValue([])
    const response = await POST(makeRequest({ changes: [{ id: ITEM, expected_updated_at: "v1", expected_price: 5 }] }))
    expect(response.status).toBe(404)
    expect(mockApplyItemPatch).not.toHaveBeenCalled()
  })

  it("reads the session user's wishlist items from the graph and applies the patch", async () => {
    signedIn()
    const stamp = "2026-12-01T10:00:00.123456+00:00"
    mockListGraphItemUpdatedAt.mockResolvedValue([{ id: ITEM, updated_at: stamp }])
    mockApplyItemPatch.mockResolvedValue({ itemId: ITEM, operations: [] })
    const response = await POST(
      makeRequest({
        userId: "someone-else",
        changes: [{ id: ITEM.toUpperCase(), expected_updated_at: stamp, expected_price: 5 }],
      })
    )
    expect(response.status).toBe(200)
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockListGraphItemUpdatedAt).toHaveBeenCalledWith(USER, [ITEM.toUpperCase()], true)
    expect(mockApplyItemPatch).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, patch: { id: ITEM.toUpperCase(), expected_price: 5 } })
    )
    expect(from).not.toHaveBeenCalled()
  })

  it("reports a conflict when the item changed", async () => {
    signedIn()
    mockListGraphItemUpdatedAt.mockResolvedValue([{ id: ITEM, updated_at: "new" }])
    const response = await POST(makeRequest({ changes: [{ id: ITEM, expected_updated_at: "old", expected_price: 5 }] }))
    expect(response.status).toBe(409)
    expect(mockApplyItemPatch).not.toHaveBeenCalled()
  })
})
