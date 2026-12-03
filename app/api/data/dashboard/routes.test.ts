import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GraphProfileMissingError } from "@/lib/graph/ensure-user"
import { GET as getBoxes } from "./boxes/route"
import { GET as getItems } from "./items/route"
import { GET as getPath } from "./path/route"
import { GET as getTags } from "./tags/route"
import { GET as getWishlist } from "./wishlist/route"

const { mockCreateSupabaseServerClient, mockGetDashboardData, reads } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetDashboardData: vi.fn(),
  reads: {
    loadRoot: vi.fn(),
    listFolderBoxes: vi.fn(),
    listFolderItems: vi.fn(),
    listWishlistForBox: vi.fn(),
    listTags: vi.fn(),
    getBoxPath: vi.fn(),
  },
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/dashboard", () => ({
  getDashboardData: mockGetDashboardData,
}))

const BOX = "11111111-2222-4333-8444-555555555555"
const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

function request(path: string): NextRequest {
  return new NextRequest(`http://localhost/api/data/dashboard/${path}`)
}

function signedIn(user: { id: string } | null) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
  })
}

describe("/api/data/dashboard routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDashboardData.mockReturnValue(reads)
  })

  it("returns 401 without a session and never queries", async () => {
    signedIn(null)
    const responses = await Promise.all([
      getBoxes(request("boxes")),
      getItems(request(`items?box=${BOX}`)),
      getWishlist(request(`wishlist?box=${BOX}`)),
      getTags(),
      getPath(request(`path?box=${BOX}`)),
    ])
    for (const response of responses) {
      expect(response.status).toBe(401)
      await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
    }
    expect(mockGetDashboardData).not.toHaveBeenCalled()
  })

  it("rejects ids that are not UUIDs before touching the session", async () => {
    const responses = await Promise.all([
      getBoxes(request("boxes?parent=not-a-uuid")),
      getItems(request("items?box=1%20OR%201=1")),
      getWishlist(request("wishlist")),
      getPath(request("path?box=")),
    ])
    for (const response of responses) expect(response.status).toBe(400)
    expect(mockCreateSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("takes the user from the session, never from the request", async () => {
    signedIn({ id: USER })
    reads.listFolderBoxes.mockResolvedValue({ boxes: [], descendantCounts: {}, childBoxCounts: { root: 0 } })
    reads.listFolderItems.mockResolvedValue([{ id: "item-1" }])
    reads.listWishlistForBox.mockResolvedValue([])
    reads.listTags.mockResolvedValue([{ id: "tag-1" }])
    reads.getBoxPath.mockResolvedValue([{ id: BOX }])

    const boxes = await getBoxes(request(`boxes?parent=${BOX}&userId=someone-else`))
    expect(boxes.status).toBe(200)
    await expect(boxes.json()).resolves.toEqual({ boxes: [], descendantCounts: {}, childBoxCounts: { root: 0 } })
    expect(reads.listFolderBoxes).toHaveBeenCalledWith(USER, BOX)

    await getBoxes(request("boxes"))
    expect(reads.listFolderBoxes).toHaveBeenLastCalledWith(USER, null)

    const items = await getItems(request("items?q=%20char%20"))
    await expect(items.json()).resolves.toEqual([{ id: "item-1" }])
    expect(reads.listFolderItems).toHaveBeenCalledWith(USER, null, "char")

    await getWishlist(request(`wishlist?box=${BOX}`))
    expect(reads.listWishlistForBox).toHaveBeenCalledWith(USER, BOX)

    await expect((await getTags()).json()).resolves.toEqual([{ id: "tag-1" }])
    expect(reads.listTags).toHaveBeenCalledWith(USER)

    await expect((await getPath(request(`path?box=${BOX}`))).json()).resolves.toEqual([{ id: BOX }])
    expect(reads.getBoxPath).toHaveBeenCalledWith(USER, BOX)
  })

  it("answers 401, not 500, for a deleted account whose token has not expired yet", async () => {
    signedIn({ id: USER })
    reads.listTags.mockRejectedValue(new GraphProfileMissingError())
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const response = await getTags()
    expect(response.status).toBe(401)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("answers 500 without leaking the error when the read fails", async () => {
    signedIn({ id: USER })
    reads.listTags.mockRejectedValue(new Error("Neo4j: connection refused at 10.0.0.1"))
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const response = await getTags()
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to load tags" })
    spy.mockRestore()
  })
})
