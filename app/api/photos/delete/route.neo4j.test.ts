import { NextResponse } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockRequireMutableUser, mockDeleteGraphPhoto, mockEnsureGraphUser, mockRelease, remove, from } = vi.hoisted(
  () => {
    const remove = vi.fn()
    return {
      mockRelease: vi.fn(),
      mockRequireMutableUser: vi.fn(),
      mockDeleteGraphPhoto: vi.fn(),
      mockEnsureGraphUser: vi.fn(),
      remove,
      from: vi.fn(),
    }
  }
)

vi.mock("@/lib/judge/require-mutable-user", () => ({ requireMutableUser: mockRequireMutableUser }))
vi.mock("@/lib/data/item-edit/neo4j", () => ({ deleteGraphPhoto: mockDeleteGraphPhoto }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/data/media-release", () => ({ releaseGraphPhotos: mockRelease }))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const PHOTO = "11111111-2222-4333-8444-555555555555"

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/photos/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as never
}

function signedIn() {
  mockRequireMutableUser.mockResolvedValue({
    ok: true,
    user: { id: USER },
    // `from` must never be used in neo4j mode: Postgres holds no photo rows for the graph.
    supabase: { from, storage: { from: vi.fn(() => ({ remove })) } },
  })
}

describe("POST /api/photos/delete in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    remove.mockResolvedValue({ error: null })
  })
  afterEach(() => vi.unstubAllEnvs())

  it("returns the session's 401 without touching the graph", async () => {
    mockRequireMutableUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    })
    const response = await POST(makeRequest({ photoId: PHOTO }))
    expect(response.status).toBe(401)
    expect(mockDeleteGraphPhoto).not.toHaveBeenCalled()
  })

  it("rejects photo ids that are not UUIDs", async () => {
    signedIn()
    const response = await POST(makeRequest({ photoId: "1 OR 1=1" }))
    expect(response.status).toBe(400)
    expect(mockDeleteGraphPhoto).not.toHaveBeenCalled()
  })

  it("answers 404 for a photo that is not the user's", async () => {
    signedIn()
    mockDeleteGraphPhoto.mockResolvedValue(null)
    const response = await POST(makeRequest({ photoId: PHOTO }))
    expect(response.status).toBe(404)
    expect(mockDeleteGraphPhoto).toHaveBeenCalledWith(USER, PHOTO)
    expect(mockRelease).not.toHaveBeenCalled()
  })

  it("deletes for the session's user and keeps the file while Postgres may still use it", async () => {
    signedIn()
    mockDeleteGraphPhoto.mockResolvedValue({
      id: PHOTO,
      storage_path: `${USER}/items/a.jpg`,
      asset_id: null,
      path_still_referenced: false,
    })
    const response = await POST(makeRequest({ photoId: PHOTO, userId: "someone-else" }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, deletedFromStorage: false })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockDeleteGraphPhoto).toHaveBeenCalledWith(USER, PHOTO)
    expect(remove).not.toHaveBeenCalled()
    expect(from).not.toHaveBeenCalled()
  })

  it("hands the deleted photo to the GC release and removes no file, even when the graph owns storage", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    signedIn()
    const deleted = {
      id: PHOTO,
      storage_path: `${USER}/items/a.jpg`,
      asset_id: null,
      path_still_referenced: false,
    }
    mockDeleteGraphPhoto.mockResolvedValue(deleted)
    const response = await POST(makeRequest({ photoId: PHOTO }))
    await expect(response.json()).resolves.toEqual({ success: true, deletedFromStorage: false })
    expect(mockRelease).toHaveBeenCalledWith(USER, [deleted])
    expect(remove).not.toHaveBeenCalled()
  })
})
