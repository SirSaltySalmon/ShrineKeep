import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WRITES_FROZEN_MESSAGE } from "@/lib/judge/require-mutable-user"
import { jsonRequest, routeMocks, signIn } from "@/lib/testing/route-mocks"
import { POST } from "./route"

const { mockMoveItems } = vi.hoisted(() => ({ mockMoveItems: vi.fn() }))

vi.mock("@/lib/supabase/server", async () => (await import("@/lib/testing/route-mocks")).supabaseServerModule())
vi.mock("@/lib/monitoring/sentry", async () => (await import("@/lib/testing/route-mocks")).sentryModule())
vi.mock("@/lib/api/move-item", () => ({ moveItems: mockMoveItems }))

const ITEM = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const ITEM_2 = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e"
const BOX = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

function move(body: unknown) {
  return POST(jsonRequest("http://localhost/api/items/move", body))
}

describe("POST /api/items/move", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 when user is not authenticated", async () => {
    signIn(null)
    const response = await move({ itemId: ITEM, targetBoxId: null })
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(mockMoveItems).not.toHaveBeenCalled()
  })

  it("returns 503 writes_frozen during the cutover freeze", async () => {
    vi.stubEnv("WRITES_FROZEN", "true")
    signIn("user-1")
    const response = await move({ itemId: ITEM, targetBoxId: null })
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: WRITES_FROZEN_MESSAGE, code: "writes_frozen" })
    expect(mockMoveItems).not.toHaveBeenCalled()
  })

  it.each([{ targetBoxId: BOX }, { itemId: "", targetBoxId: null }, { itemIds: [], itemId: ITEM }])(
    "returns 400 when no item id(s) are provided (%j)",
    async (body) => {
      signIn("user-1")
      const response = await move(body)
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: "itemId or itemIds array is required" })
      expect(mockMoveItems).not.toHaveBeenCalled()
    }
  )

  it.each([
    [{ itemIds: [ITEM, 42], targetBoxId: null }, "Invalid item id"],
    [{ itemIds: ITEM, targetBoxId: null }, "Invalid item id"],
    [{ itemId: ITEM, targetBoxId: 7 }, "Invalid box id"],
    [{ itemId: "item-1", targetBoxId: null }, "Invalid item id"],
    [{ itemIds: [ITEM, "nope"], targetBoxId: BOX }, "Invalid item id"],
    [{ itemId: ITEM, targetBoxId: "not-a-uuid" }, "Invalid box id"],
    [{ itemId: ITEM, targetBoxId: "" }, "Invalid box id"],
  ])("returns 400 for ids that are not uuids, before any query (%j)", async (body, error) => {
    signIn("user-1")
    const response = await move(body)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error })
    expect(mockMoveItems).not.toHaveBeenCalled()
  })

  it("returns 400 for a body that is not JSON", async () => {
    signIn("user-1")
    const response = await move("{not json")
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" })
  })

  it("returns moved count on successful move", async () => {
    signIn("user-1")
    mockMoveItems.mockResolvedValue({ movedCount: 2 })
    const response = await move({ itemIds: [ITEM, ITEM_2], targetBoxId: BOX })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, movedCount: 2 })
    expect(mockMoveItems).toHaveBeenCalledWith(expect.anything(), "user-1", [ITEM, ITEM_2], BOX)
  })

  it("moves a single item to the root when the target is omitted", async () => {
    signIn("user-1")
    mockMoveItems.mockResolvedValue({ movedCount: 1 })
    const response = await move({ itemId: ITEM })
    expect(response.status).toBe(200)
    expect(mockMoveItems).toHaveBeenCalledWith(expect.anything(), "user-1", [ITEM], null)
  })

  it("falls back to itemId when itemIds is null", async () => {
    signIn("user-1")
    mockMoveItems.mockResolvedValue({ movedCount: 1 })
    const response = await move({ itemId: ITEM, itemIds: null, targetBoxId: BOX })
    expect(response.status).toBe(200)
    expect(mockMoveItems).toHaveBeenCalledWith(expect.anything(), "user-1", [ITEM], BOX)
  })

  it.each(["Some items not found or do not belong to user", "invalid collection target"])(
    "keeps answering the domain error %j with its own text, unreported",
    async (message) => {
      signIn("user-1")
      mockMoveItems.mockRejectedValue(Object.assign(new Error(message), { code: "23514" }))
      const response = await move({ itemId: ITEM, targetBoxId: BOX })
      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({ error: message })
      expect(routeMocks.captureRouteException).not.toHaveBeenCalled()
    }
  )

  it("maps privacy_conflict to HTTP 409", async () => {
    signIn("user-1")
    mockMoveItems.mockRejectedValue({ code: "P0001", message: "privacy_conflict" })
    const response = await move({ itemId: ITEM, targetBoxId: BOX })
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error:
        "This move would make the wishlist item visible to more people. Keep its current target or choose a box with the same or more restricted visibility.",
      code: "privacy_conflict",
    })
  })

  it("answers an unexpected failure with the fixed message and reports it", async () => {
    signIn("user-1")
    const failure = new Error('duplicate key value violates unique constraint "items_pkey"')
    mockMoveItems.mockRejectedValue(failure)
    const response = await move({ itemId: ITEM, targetBoxId: BOX })
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to move item" })
    expect(routeMocks.captureRouteException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ route: "/api/items/move", userId: "user-1" })
    )
  })
})
