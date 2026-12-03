import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { loadWishlistItemRows } from "./client"

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function supabaseQuery(result: { data: unknown; error: unknown }) {
  const query: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const method of ["select", "eq"]) query[method] = vi.fn().mockReturnValue(query)
  query.order = vi.fn().mockResolvedValue(result)
  return query
}

describe("wishlist page item list", () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("supabase mode: the signed-in user's wishlist items with photos and tags, newest first", async () => {
    const query = supabaseQuery({ data: [{ id: "item-1" }], error: null })
    const supabase = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
      from: vi.fn().mockReturnValue(query),
    }
    await expect(loadWishlistItemRows(supabase as never)).resolves.toEqual([{ id: "item-1" }])
    expect(supabase.from).toHaveBeenCalledWith("items")
    expect(query.select.mock.calls[0][0]).toMatch(/\*,\s*photos \(\*\),\s*item_tags \(\s*tag:tags \(\*\)\s*\)/)
    expect(query.eq).toHaveBeenCalledWith("user_id", "user-1")
    expect(query.eq).toHaveBeenCalledWith("is_wishlist", true)
    expect(query.order).toHaveBeenCalledWith("created_at", { ascending: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("supabase mode: nothing without a user, and query errors are thrown", async () => {
    const signedOut = { auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) }, from: vi.fn() }
    await expect(loadWishlistItemRows(signedOut as never)).resolves.toBeNull()
    expect(signedOut.from).not.toHaveBeenCalled()

    const failing = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-1" } } }) },
      from: vi.fn().mockReturnValue(supabaseQuery({ data: null, error: { message: "boom" } })),
    }
    await expect(loadWishlistItemRows(failing as never)).rejects.toEqual({ message: "boom" })
  })

  it("neo4j mode: one call to the data route, never the browser Supabase client", async () => {
    vi.stubEnv("NEXT_PUBLIC_DATA_BACKEND", "neo4j")
    const supabase = { from: vi.fn(), auth: { getUser: vi.fn() } }
    fetchMock.mockResolvedValue(json([{ id: "item-1", photos: [], item_tags: [] }]))
    await expect(loadWishlistItemRows(supabase as never)).resolves.toEqual([
      { id: "item-1", photos: [], item_tags: [] },
    ])
    expect(fetchMock).toHaveBeenCalledWith("/api/data/wishlist/items", { cache: "no-store" })

    fetchMock.mockResolvedValue(json({ error: "Unauthorized" }, 401))
    await expect(loadWishlistItemRows(supabase as never)).resolves.toBeNull()

    fetchMock.mockResolvedValue(json({ error: "Failed to load wishlist" }, 500))
    await expect(loadWishlistItemRows(supabase as never)).rejects.toThrow("Failed to load wishlist")
    expect(supabase.from).not.toHaveBeenCalled()
    expect(supabase.auth.getUser).not.toHaveBeenCalled()
  })
})
