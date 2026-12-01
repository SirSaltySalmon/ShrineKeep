import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const { mockCreateSupabaseServerClient, mockEnsureGraphUser, graph } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
  graph: {
    listWishlistItems: vi.fn(),
    resolveCollectionItems: vi.fn(),
    pageCollectionItems: vi.fn(),
    readWishlistContext: vi.fn(),
  },
}))

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: mockCreateSupabaseServerClient }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/data/wishlist/neo4j", () => ({ createGraphWishlistData: () => graph }))

const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function signedIn(user: { id: string } | null) {
  const from = vi.fn()
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from,
  })
  return from
}

describe("GET /api/data/wishlist/items in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
  })
  afterEach(() => vi.unstubAllEnvs())

  it("returns 401 without a session and never reads the graph", async () => {
    signedIn(null)
    const response = await GET()
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(graph.listWishlistItems).not.toHaveBeenCalled()
  })

  it("lists the session user's wishlist from the graph, uncached", async () => {
    const from = signedIn({ id: USER })
    graph.listWishlistItems.mockResolvedValue([{ id: "item-1", photos: [], item_tags: [] }])
    const response = await GET()
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual([{ id: "item-1", photos: [], item_tags: [] }])
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(graph.listWishlistItems).toHaveBeenCalledWith(USER)
    expect(from).not.toHaveBeenCalled()
  })

  it("answers 500 without leaking the graph error", async () => {
    signedIn({ id: USER })
    graph.listWishlistItems.mockRejectedValue(new Error("Neo.ClientError.Statement.SyntaxError"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    const response = await GET()
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to load wishlist" })
  })
})
