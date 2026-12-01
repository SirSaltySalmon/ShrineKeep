import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"

const { mockCreateSupabaseServerClient, mockCreateItems, mockGetOwnedBoxIdSet } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockCreateItems: vi.fn(),
  mockGetOwnedBoxIdSet: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/api/create-item", () => ({
  createItems: mockCreateItems,
}))

vi.mock("@/lib/api/validate-box-ownership", () => ({
  getOwnedBoxIdSet: mockGetOwnedBoxIdSet,
}))

const { mockEnsureGraphUser } = vi.hoisted(() => ({ mockEnsureGraphUser: vi.fn() }))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

// Real implementations by default (supabase mode); the neo4j tests below replace the graph reads.
vi.mock("@/lib/data/item-create", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/data/item-create")>()
  return {
    listItemsForImportPreview: vi.fn(actual.listItemsForImportPreview),
    listItemsForSuggestionPreview: vi.fn(actual.listItemsForSuggestionPreview),
    rollbackCreatedBox: vi.fn(actual.rollbackCreatedBox),
  }
})

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/wishlist/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function baseSupabase() {
  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
  }
}

describe("POST /api/wishlist/import", () => {
  beforeEach(() => vi.clearAllMocks())

  it("requires authentication", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })
    const response = await POST(makeRequest({}) as any)
    expect(response.status).toBe(401)
  })

  it("previews existing collection and wishlist name matches", async () => {
    const eq = vi.fn().mockResolvedValue({
      data: [
        { name: "Card One", is_wishlist: false },
        { name: "Card Two", is_wishlist: true },
      ],
      error: null,
    })
    const select = vi.fn().mockReturnValue({ eq })
    mockCreateSupabaseServerClient.mockResolvedValue({
      ...baseSupabase(),
      from: vi.fn().mockReturnValue({ select }),
    })

    const response = await POST(
      makeRequest({
        mode: "preview",
        items: [{ name: "Card One" }, { name: "Card Two" }, { name: "Card Three" }],
      }) as any
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [
        { name: "Card One", existingMatch: "collection" },
        { name: "Card Two", existingMatch: "wishlist" },
        { name: "Card Three", existingMatch: null },
      ],
    })
  })

  it("imports only the approved wishlist rows into the selected box", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(baseSupabase())
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set(["box-1"]))
    mockCreateItems.mockResolvedValue({ itemIds: ["wish-1"], operations: [] })

    const response = await POST(
      makeRequest({
        mode: "apply",
        targetBoxId: "box-1",
        items: [{ name: "Card One", expected_price: 4.5 }],
      }) as any
    )

    expect(response.status).toBe(200)
    expect(mockCreateItems).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        items: [
          expect.objectContaining({
            itemData: expect.objectContaining({
              name: "Card One",
              expected_price: 4.5,
              wishlist_target_box_id: "box-1",
              is_wishlist: true,
            }),
          }),
        ],
      })
    )
  })
})

describe("POST /api/wishlist/import in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })
    const response = await POST(makeRequest({ mode: "apply", items: [{ name: "Wish" }] }) as any)
    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })

  it("returns 404 for a target box id the user does not own", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(baseSupabase())
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set())
    const response = await POST(
      makeRequest({ mode: "apply", targetBoxId: "not-a-uuid", items: [{ name: "Wish" }] }) as any
    )
    expect(response.status).toBe(404)
    expect(mockCreateItems).not.toHaveBeenCalled()
  })

  it("previews from the graph for the session user", async () => {
    const { listItemsForImportPreview } = await import("@/lib/data/item-create")
    mockCreateSupabaseServerClient.mockResolvedValue(baseSupabase())
    vi.mocked(listItemsForImportPreview).mockResolvedValueOnce([
      { name: "Card One", is_wishlist: false },
      { name: "Card Two", is_wishlist: true },
    ])
    const response = await POST(
      makeRequest({ mode: "preview", items: [{ name: "card one" }, { name: "Card Two" }, { name: "New" }] }) as any
    )
    expect(response.status).toBe(200)
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(vi.mocked(listItemsForImportPreview).mock.calls[0][1]).toBe("user-1")
    await expect(response.json()).resolves.toEqual({
      items: [
        { name: "card one", existingMatch: "collection" },
        { name: "Card Two", existingMatch: "wishlist" },
        { name: "New", existingMatch: null },
      ],
    })
  })

  it("imports as the session user", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(baseSupabase())
    mockCreateItems.mockResolvedValue({ itemIds: ["wish-1"], operations: [] })
    const response = await POST(makeRequest({ mode: "apply", items: [{ name: "Wish" }] }) as any)
    expect(response.status).toBe(200)
    const call = mockCreateItems.mock.calls[0][0]
    expect(call.userId).toBe("user-1")
    expect(call.items[0].itemData.user_id).toBe("user-1")
  })
})
