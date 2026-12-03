import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET, POST } from "./route"

const { mockCreateSupabaseServerClient, mockList, mockAdd, mockEnsureGraphUser } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockList: vi.fn(),
  mockAdd: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/data/stats/neo4j", () => ({
  listGraphValueHistory: mockList,
  addGraphValuePoint: mockAdd,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

const ITEM = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

/** A session for `user`, whose sandbox row (read by `requireMutableUser`) is absent. */
function signedIn(user: { id: string } | null) {
  const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
  const chain = { select: () => chain, eq: () => chain, maybeSingle }
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    from: vi.fn(() => chain),
  })
}

function get(query: string) {
  return GET(new NextRequest(`http://localhost/api/data/stats/value-history${query}`))
}

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/data/stats/value-history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  )
}

describe("/api/data/stats/value-history", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe("GET", () => {
    it("is not served in supabase mode", async () => {
      vi.stubEnv("DATA_BACKEND", "supabase")
      expect((await get(`?itemId=${ITEM}`)).status).toBe(404)
    })

    it("returns 401 without a session", async () => {
      signedIn(null)
      expect((await get(`?itemId=${ITEM}`)).status).toBe(401)
      expect(mockList).not.toHaveBeenCalled()
    })

    it.each([[""], ["?itemId="], ["?itemId=item-1"]])(
      "returns 400 for a missing or malformed item id (%s)",
      async (query) => {
        signedIn({ id: "user-1" })
        const response = await get(query)
        expect(response.status).toBe(400)
        await expect(response.json()).resolves.toEqual({ error: "Invalid item id" })
        expect(mockList).not.toHaveBeenCalled()
      }
    )

    it("lists the session user's history", async () => {
      signedIn({ id: "user-1" })
      const rows = [{ id: "p", item_id: ITEM, value: 3, recorded_at: "2026-01-01T00:00:00+00:00" }]
      mockList.mockResolvedValue(rows)
      const response = await get(`?itemId=${ITEM}&userId=someone-else`)
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual(rows)
      expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
      expect(mockList).toHaveBeenCalledWith("user-1", ITEM)
    })
  })

  describe("POST", () => {
    it("is not served in supabase mode", async () => {
      vi.stubEnv("DATA_BACKEND", "supabase")
      expect((await post({ itemId: ITEM, value: 1 })).status).toBe(404)
    })

    it("returns 401 without a session", async () => {
      signedIn(null)
      expect((await post({ itemId: ITEM, value: 1 })).status).toBe(401)
      expect(mockAdd).not.toHaveBeenCalled()
    })

    it.each([
      ["not json"],
      [{ value: 1 }],
      [{ itemId: "item-1", value: 1 }],
      [{ itemId: ITEM }],
      [{ itemId: ITEM, value: "1" }],
      [{ itemId: ITEM, value: 1e8 }],
      [{ itemId: ITEM, value: 1, recordedAt: "yesterday-ish" }],
    ])("returns 400 for a bad body (%j)", async (body) => {
      signedIn({ id: "user-1" })
      expect((await post(body)).status).toBe(400)
      expect(mockAdd).not.toHaveBeenCalled()
    })

    it("records a rounded value for the session user", async () => {
      signedIn({ id: "user-1" })
      mockAdd.mockResolvedValue(true)
      const response = await post({ itemId: ITEM.toUpperCase(), value: 1.005, userId: "someone-else" })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ success: true })
      expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
      expect(mockAdd).toHaveBeenCalledWith("user-1", ITEM.toUpperCase(), 1.01, null)
    })

    it("passes a normalised date when one is given", async () => {
      signedIn({ id: "user-1" })
      mockAdd.mockResolvedValue(true)
      await post({ itemId: ITEM, value: 2, recordedAt: "2026-03-01T12:00:00+02:00" })
      expect(mockAdd).toHaveBeenCalledWith("user-1", ITEM, 2, "2026-03-01T10:00:00.000Z")
    })

    it("returns 404 when the item is not the user's", async () => {
      signedIn({ id: "user-1" })
      mockAdd.mockResolvedValue(false)
      expect((await post({ itemId: ITEM, value: 2 })).status).toBe(404)
    })
  })
})
