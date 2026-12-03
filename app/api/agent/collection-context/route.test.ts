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
  return new Request("http://localhost/api/agent/collection-context", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/agent/collection-context", () => {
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
    expect(query.eq).toHaveBeenCalledWith("is_wishlist", false)
  })

  it("requires authentication", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })
    const response = await POST(makeRequest({}) as any)
    expect(response.status).toBe(401)
  })

  it("limits explicit item resolution batches", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })
    const response = await POST(
      makeRequest({ itemIds: Array.from({ length: 101 }, (_, index) => `item-${index}`) }) as any
    )
    expect(response.status).toBe(400)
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
    expect(query.order).toHaveBeenNthCalledWith(1, "position", { ascending: true })
    expect(query.order).toHaveBeenNthCalledWith(2, "id", { ascending: true })
    expect(range).toHaveBeenCalledWith(0, 9)
  })
})

describe("POST /api/agent/collection-context in neo4j mode", () => {
  const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const BOX = "11111111-2222-4333-8444-555555555555"
  const ITEM = "99999999-2222-4333-8444-555555555555"

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    graph.resolveCollectionItems.mockResolvedValue([])
    graph.pageCollectionItems.mockResolvedValue({ rows: [], total: 0 })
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
    const response = await POST(makeRequest({ boxId: BOX }) as any)
    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(graph.pageCollectionItems).not.toHaveBeenCalled()
  })

  it.each([
    [{ boxId: "not-a-uuid" }],
    [{ boxId: "1 OR 1=1", includeDescendants: true }],
    [{ itemIds: [ITEM, "item-1"] }],
  ])("rejects ids that are not UUIDs: %j", async (body) => {
    signedIn({ id: USER })
    const response = await POST(makeRequest(body) as any)
    expect(response.status).toBe(400)
    expect(mockGetOwnedBoxIdSet).not.toHaveBeenCalled()
    expect(graph.pageCollectionItems).not.toHaveBeenCalled()
    expect(graph.resolveCollectionItems).not.toHaveBeenCalled()
  })

  it("reads the graph for the session's user, ids lower-cased, never through supabase-js", async () => {
    const from = signedIn({ id: USER })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set([BOX]))
    graph.pageCollectionItems.mockResolvedValue({
      rows: [
        {
          id: ITEM,
          name: "Vase",
          description: null,
          current_value: 2,
          acquisition_price: null,
          updated_at: "2026-01-02T03:04:05.123456+00:00",
          item_tags: [{ tag: { id: "t1", name: "Rare" } }],
        },
      ],
      total: 30,
    })
    const response = await POST(
      makeRequest({ boxId: BOX.toUpperCase(), includeDescendants: true, userId: "someone-else" }) as any
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      items: [
        {
          id: ITEM,
          name: "Vase",
          current_value: 2,
          updated_at: "2026-01-02T03:04:05.123456+00:00",
          tags: [{ id: "t1", name: "Rare" }],
        },
      ],
      total: 30,
      nextOffset: 25,
    })
    expect(mockGetOwnedBoxIdSet).toHaveBeenCalledWith(expect.anything(), USER, [BOX])
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(graph.pageCollectionItems).toHaveBeenCalledWith(USER, {
      boxId: BOX,
      includeDescendants: true,
      offset: 0,
      limit: 25,
    })
    expect(from).not.toHaveBeenCalled()

    await POST(makeRequest({ itemIds: [ITEM.toUpperCase(), ITEM] }) as any)
    expect(graph.resolveCollectionItems).toHaveBeenCalledWith(USER, [ITEM])
  })

  it("answers 404 for a box the user does not own", async () => {
    signedIn({ id: USER })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set())
    const response = await POST(makeRequest({ boxId: BOX }) as any)
    expect(response.status).toBe(404)
    expect(graph.pageCollectionItems).not.toHaveBeenCalled()
  })
})
