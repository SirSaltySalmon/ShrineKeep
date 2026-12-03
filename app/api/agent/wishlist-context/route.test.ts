import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockGetOwnedBoxIdSet, mockEnsureGraphUser, graph } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetOwnedBoxIdSet: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
  graph: {
    listWishlistItems: vi.fn(),
    resolveCollectionItems: vi.fn(),
    pageCollectionItems: vi.fn(),
    readWishlistContext: vi.fn(),
  },
}))

vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/data/wishlist/neo4j", () => ({ createGraphWishlistData: () => graph }))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/api/validate-box-ownership", () => ({
  getOwnedBoxIdSet: mockGetOwnedBoxIdSet,
}))

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/agent/wishlist-context", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/agent/wishlist-context", () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([false, true])("returns intact evidence links with full description=%s", async (includeFullDescription) => {
    const url = "https://shop.example.com/exact-variant"
    const description = `${"Notes ".repeat(60)}[Evidence](${url})`
    const query: Record<string, ReturnType<typeof vi.fn>> = {}
    for (const method of ["select", "eq", "is", "order"]) query[method] = vi.fn().mockReturnValue(query)
    query.range = vi
      .fn()
      .mockResolvedValue({ data: [{ id: "item-1", name: "Variant", description }], count: 1, error: null })
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
      from: vi.fn().mockReturnValue(query),
    })
    const response = await POST(makeRequest({ includeFullDescription }) as any)
    expect(response.status).toBe(200)
    expect((await response.json()).items[0]).toMatchObject({
      description: includeFullDescription ? description : description.slice(0, 300),
      description_truncated: !includeFullDescription,
      description_urls: [url],
    })
    expect(query.eq).toHaveBeenCalledWith("user_id", "user-1")
    expect(query.eq).toHaveBeenCalledWith("is_wishlist", true)
  })

  it("uses item id as the unique pagination tie-breaker", async () => {
    const range = vi.fn().mockResolvedValue({ data: [], count: 0, error: null })
    const query: Record<string, ReturnType<typeof vi.fn>> = {}
    for (const method of ["select", "eq", "is", "order"]) {
      query[method] = vi.fn().mockReturnValue(query)
    }
    query.range = range

    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
      from: vi.fn().mockReturnValue(query),
    })

    const response = await POST(makeRequest({ offset: 0, limit: 10 }) as any)

    expect(response.status).toBe(200)
    expect(query.order).toHaveBeenNthCalledWith(1, "created_at", { ascending: false })
    expect(query.order).toHaveBeenNthCalledWith(2, "id", { ascending: false })
    expect(range).toHaveBeenCalledWith(0, 9)
  })
})

describe("POST /api/agent/wishlist-context in neo4j mode", () => {
  const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const BOX = "11111111-2222-4333-8444-555555555555"
  const ITEM = "99999999-2222-4333-8444-555555555555"

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    graph.readWishlistContext.mockResolvedValue({ rows: [], total: 0, boxNames: {} })
  })
  afterEach(() => vi.unstubAllEnvs())

  function signedIn(user: { id: string } | null) {
    const from = vi.fn()
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
      from,
    })
    return from
  }

  it("returns 401 without a session and never reads the graph", async () => {
    signedIn(null)
    const response = await POST(makeRequest({ all: true }) as any)
    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(graph.readWishlistContext).not.toHaveBeenCalled()
  })

  it.each([
    [{ boxId: "not-a-uuid" }],
    [{ itemIds: ["item-1"] }],
    [{ itemIds: [ITEM, "x'); MATCH (n) DETACH DELETE n //"] }],
  ])("rejects ids that are not UUIDs: %j", async (body) => {
    signedIn({ id: USER })
    const response = await POST(makeRequest(body) as any)
    expect(response.status).toBe(400)
    expect(mockGetOwnedBoxIdSet).not.toHaveBeenCalled()
    expect(graph.readWishlistContext).not.toHaveBeenCalled()
  })

  it("reads the graph for the session's user and keeps the response contract", async () => {
    const from = signedIn({ id: USER })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set([BOX]))
    graph.readWishlistContext.mockResolvedValue({
      rows: [
        {
          id: ITEM,
          name: "Wish",
          description: null,
          expected_price: 9.5,
          current_value: null,
          updated_at: "2026-01-02T03:04:05+00:00",
          wishlist_target_box_id: BOX,
          item_tags: [],
        },
      ],
      total: 1,
      boxNames: { [BOX]: "Shelf" },
    })
    const response = await POST(makeRequest({ boxId: BOX.toUpperCase(), userId: "someone-else" }) as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          id: ITEM,
          name: "Wish",
          description: null,
          description_truncated: false,
          description_urls: [],
          expected_price: 9.5,
          current_value: null,
          tags: [],
          updated_at: "2026-01-02T03:04:05+00:00",
          target_box_id: BOX,
          target_box_name: "Shelf",
        },
      ],
      total: 1,
      nextOffset: null,
    })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(graph.readWishlistContext).toHaveBeenCalledWith(USER, {
      itemIds: null,
      all: false,
      boxId: BOX,
      offset: 0,
      limit: 25,
    })
    expect(from).not.toHaveBeenCalled()

    await POST(makeRequest({ itemIds: [ITEM.toUpperCase()] }) as any)
    expect(graph.readWishlistContext).toHaveBeenLastCalledWith(USER, expect.objectContaining({ itemIds: [ITEM] }))

    // A truthy non-boolean `all` reads everything, as the supabase query always did.
    await POST(makeRequest({ all: "true", boxId: "not-a-uuid" }) as any)
    expect(graph.readWishlistContext).toHaveBeenLastCalledWith(USER, expect.objectContaining({ all: true }))
  })
})
