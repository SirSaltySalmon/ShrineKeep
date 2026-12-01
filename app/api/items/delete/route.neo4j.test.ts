import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockDeleteGraphItems, mockEnsureGraphUser, mockFindReferenced } = vi.hoisted(
  () => ({
    mockCreateSupabaseServerClient: vi.fn(),
    mockDeleteGraphItems: vi.fn(),
    mockEnsureGraphUser: vi.fn(),
    mockFindReferenced: vi.fn(),
  })
)

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/item-move/neo4j", () => ({
  deleteGraphItems: mockDeleteGraphItems,
}))

vi.mock("@/lib/data/subtree/photo-references", () => ({
  findGraphReferencedStoragePaths: mockFindReferenced,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

const USER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
const ITEM = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const OTHER_ITEM = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e"

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/items/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function signedIn(user: { id: string } | null) {
  const remove = vi.fn().mockResolvedValue({ data: [], error: null })
  const storageFrom = vi.fn(() => ({ remove }))
  // Only the session's sandbox check (on `users`) may reach Postgres; item data must come from the graph.
  const from = vi.fn((table: string) => {
    throw new Error(`neo4j mode must not query ${table} in Postgres`)
  })
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from,
    storage: { from: storageFrom },
  })
  return { from, storageFrom, remove }
}

const PHOTOS = [
  { id: "p1", storage_path: `${USER}/items/a.jpg`, asset_id: null },
  { id: "p2", storage_path: `${USER}/items/shared.jpg`, asset_id: null },
  { id: "p3", storage_path: `${USER}/items/registered.jpg`, asset_id: "asset-1" },
  { id: "p4", storage_path: "someone-else/items/b.jpg", asset_id: null },
]

describe("POST /api/items/delete in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    mockEnsureGraphUser.mockResolvedValue(undefined)
    mockFindReferenced.mockResolvedValue(new Set([`${USER}/items/shared.jpg`]))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await POST(makeRequest({ itemId: ITEM }) as any)
    expect(response.status).toBe(401)
    expect(mockDeleteGraphItems).not.toHaveBeenCalled()
  })

  it.each([[{ itemId: "item-1" }], [{ itemIds: [ITEM, "nope"] }], [{ itemIds: [ITEM, null] }], [{ itemIds: ITEM }]])(
    "returns 400 for ids that are not uuids (%j)",
    async (body) => {
      signedIn({ id: USER })
      const response = await POST(makeRequest(body) as any)
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: "Invalid item id" })
      expect(mockDeleteGraphItems).not.toHaveBeenCalled()
    }
  )

  it("deletes through the graph with the session user and leaves storage alone by default", async () => {
    const { from, storageFrom } = signedIn({ id: USER })
    mockDeleteGraphItems.mockResolvedValue({ deletedCount: 2, photos: PHOTOS })
    const response = await POST(makeRequest({ itemIds: [ITEM, OTHER_ITEM], userId: "someone-else" }) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, deletedPhotos: 0, deletedCount: 2 })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockEnsureGraphUser.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteGraphItems.mock.invocationCallOrder[0])
    expect(mockDeleteGraphItems).toHaveBeenCalledWith(USER, [ITEM, OTHER_ITEM])
    expect(storageFrom).not.toHaveBeenCalled()
    expect(mockFindReferenced).not.toHaveBeenCalled()
    expect(from.mock.calls.map((call) => call[0]).filter((table) => table !== "users")).toEqual([])
  })

  it("removes only unregistered, unshared files in the user's folder once the graph owns storage", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const { storageFrom, remove } = signedIn({ id: USER })
    mockDeleteGraphItems.mockResolvedValue({ deletedCount: 1, photos: PHOTOS })
    const response = await POST(makeRequest({ itemId: ITEM }) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, deletedPhotos: 1, deletedCount: 1 })
    expect(mockFindReferenced).toHaveBeenCalledWith(USER, [`${USER}/items/a.jpg`, `${USER}/items/shared.jpg`])
    expect(storageFrom).toHaveBeenCalledWith("item-photos")
    expect(remove).toHaveBeenCalledWith([`${USER}/items/a.jpg`])
  })

  it("passes ownership errors through as the Supabase path does", async () => {
    const { storageFrom } = signedIn({ id: USER })
    mockDeleteGraphItems.mockRejectedValue(new Error("Some items not found or do not belong to user"))
    const response = await POST(makeRequest({ itemIds: [ITEM, OTHER_ITEM] }) as any)
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Some items not found or do not belong to user" })
    expect(storageFrom).not.toHaveBeenCalled()
  })
})
