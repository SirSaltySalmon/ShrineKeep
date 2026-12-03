import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"
import { ItemCapExceededError } from "@/lib/api/item-cap-error"

const {
  mockCreateSupabaseServerClient,
  mockCreateItems,
  mockExpandItemRefsToCreateInputs,
  mockGetOwnedBoxIdSet,
  mockStartRouteSpan,
} = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockCreateItems: vi.fn(),
  mockExpandItemRefsToCreateInputs: vi.fn(),
  mockGetOwnedBoxIdSet: vi.fn(),
  mockStartRouteSpan: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/api/create-item", () => ({
  createItems: mockCreateItems,
}))

vi.mock("@/lib/api/copy-expand", () => ({
  expandItemRefsToCreateInputs: mockExpandItemRefsToCreateInputs,
}))

vi.mock("@/lib/api/validate-box-ownership", () => ({
  getOwnedBoxIdSet: mockGetOwnedBoxIdSet,
}))

vi.mock("@/lib/monitoring/sentry", () => ({
  startRouteSpan: mockStartRouteSpan,
}))

const { mockEnsureGraphUser } = vi.hoisted(() => ({ mockEnsureGraphUser: vi.fn() }))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/items/paste", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/items/paste", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartRouteSpan.mockImplementation(async (_name, _op, _attrs, callback) => callback())
  })

  it("returns 401 when user is not authenticated", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })

    const response = await POST(makeRequest({ items: [] }) as any)

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
  })

  it("returns 400 when items array is missing", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })

    const response = await POST(makeRequest({}) as any)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: "items array is required and must not be empty",
    })
  })

  it("returns 403 when item cap is exceeded", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set<string>())
    mockCreateItems.mockRejectedValue(new ItemCapExceededError(100, 100))

    const response = await POST(
      makeRequest({
        items: [
          {
            name: "Camera",
            is_wishlist: false,
            photos: [],
          },
        ],
      }) as any
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: "item_limit_reached",
      currentCount: 100,
      cap: 100,
    })
  })

  it("returns 400 for a body that is not a JSON object", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })

    const malformed = new Request("http://localhost/api/items/paste", { method: "POST", body: "{not json" })
    for (const request of [malformed, makeRequest(null)]) {
      const response = await POST(request as any)
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: "Request body must be a JSON object" })
    }
  })

  it.each([
    [{ items: ["Camera"] }, "items must be objects"],
    [{ items: [{ name: 42, is_wishlist: false }] }, "name must be a string"],
    [{ items: [{ name: "Camera", current_value: "320" }] }, "current_value must be a number or null"],
    [{ sourceItemIds: [1], target: { boxId: null, isWishlist: false } }, "sourceItemIds must be strings"],
    [{ sourceItemIds: ["item-1"], target: { boxId: 7, isWishlist: false } }, "target.boxId must be a string or null"],
  ])("returns 400 for wrongly typed payload %j", async (body, error) => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })

    const response = await POST(makeRequest(body) as any)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error })
    expect(mockExpandItemRefsToCreateInputs).not.toHaveBeenCalled()
    expect(mockCreateItems).not.toHaveBeenCalled()
  })

  it("answers 500 with a fixed message and keeps database text out of the body", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set<string>())
    const dbError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "items"',
    }
    mockCreateItems.mockRejectedValue(dbError)

    const response = await POST(makeRequest({ items: [{ name: "Camera", is_wishlist: false, photos: [] }] }) as any)

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Could not paste the items. Try again." })
    expect(consoleError).toHaveBeenCalledWith("Error creating items paste:", dbError)
    consoleError.mockRestore()
  })

  it("creates items and returns item ids for valid payload", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    })
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set<string>(["box-1"]))
    mockCreateItems.mockResolvedValue({
      itemIds: ["item-1"],
      operations: ["created 1 item(s)"],
    })

    const response = await POST(
      makeRequest({
        items: [
          {
            name: "  Camera  ",
            description: "  Film camera  ",
            is_wishlist: false,
            box_id: "box-1",
            photos: [{ url: "https://example.com/p.jpg", is_thumbnail: true }],
            current_value: 320,
          },
        ],
      }) as any
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      itemIds: ["item-1"],
      operations: ["created 1 item(s)"],
    })

    expect(mockCreateItems).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        items: [
          expect.objectContaining({
            itemData: expect.objectContaining({
              name: "Camera",
              description: "Film camera",
              user_id: "user-1",
              box_id: "box-1",
              is_wishlist: false,
            }),
          }),
        ],
      })
    )
    expect(mockExpandItemRefsToCreateInputs).not.toHaveBeenCalled()
  })
})

describe("POST /api/items/paste in neo4j mode", () => {
  const liveClient = () => ({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi
            .fn()
            .mockResolvedValue({ data: { is_sandbox: false, sandbox_expires_at: null }, error: null }),
        }),
      }),
    }),
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockStartRouteSpan.mockImplementation(async (_name, _op, _attrs, callback) => callback())
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set())
    mockCreateItems.mockResolvedValue({ itemIds: ["item-1"], operations: [] })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
    })

    const response = await POST(makeRequest({ items: [] }) as any)

    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })

  it("returns 400 for a tag id that is not a UUID", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(liveClient())

    const response = await POST(
      makeRequest({ items: [{ name: "Card", is_wishlist: false, photos: [], tag_ids: ["bad"] }] }) as any
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid tag id" })
    expect(mockCreateItems).not.toHaveBeenCalled()
  })

  it("returns 400 for a box id the user does not own", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(liveClient())

    const response = await POST(
      makeRequest({ items: [{ name: "Card", is_wishlist: false, photos: [], box_id: "not-a-uuid" }] }) as any
    )

    expect(response.status).toBe(400)
    expect(mockCreateItems).not.toHaveBeenCalled()
  })

  it("pastes as the session user", async () => {
    mockCreateSupabaseServerClient.mockResolvedValue(liveClient())

    const response = await POST(makeRequest({ items: [{ name: "Card", is_wishlist: false, photos: [] }] }) as any)

    expect(response.status).toBe(200)
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    const call = mockCreateItems.mock.calls[0][0]
    expect(call.userId).toBe("user-1")
    expect(call.items[0].itemData.user_id).toBe("user-1")
  })
})
