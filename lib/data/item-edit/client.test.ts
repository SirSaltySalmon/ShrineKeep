import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTagInline, loadUserTags, loadWishlistTargetBoxName } from "./client"

const BOX = "11111111-2222-4333-8444-555555555555"

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

describe("item dialog reads in neo4j mode", () => {
  const fetchMock = vi.fn()
  // The browser Supabase client must not be used for data in neo4j mode.
  const supabase = { from: vi.fn(), auth: { getUser: vi.fn() } } as never

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_DATA_BACKEND", "neo4j")
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("reads the target box name through the item-edit route", async () => {
    fetchMock.mockResolvedValue(json({ name: "Shelf" }))
    await expect(loadWishlistTargetBoxName(supabase, BOX)).resolves.toBe("Shelf")
    expect(fetchMock).toHaveBeenCalledWith(`/api/data/item-edit/box-name?box=${BOX}`, { cache: "no-store" })
    fetchMock.mockResolvedValue(json({ error: "Invalid box id" }, 400))
    await expect(loadWishlistTargetBoxName(supabase, "nope")).resolves.toBeNull()
  })

  it("reads the user's tags through the dashboard tags route", async () => {
    fetchMock.mockResolvedValue(json([{ id: "t1", name: "Red", color: "red" }]))
    await expect(loadUserTags(supabase)).resolves.toEqual([{ id: "t1", name: "Red", color: "red" }])
    expect(fetchMock).toHaveBeenCalledWith("/api/data/dashboard/tags", { cache: "no-store" })
  })

  it("creates a tag through POST /api/tags and passes its errors on", async () => {
    fetchMock.mockResolvedValue(json({ id: "t2", name: "Blue", color: "blue" }))
    await expect(createTagInline(supabase, "Blue", "blue")).resolves.toEqual({
      ok: true,
      tag: { id: "t2", name: "Blue", color: "blue" },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tags",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "Blue", color: "blue" }) })
    )

    fetchMock.mockResolvedValue(json({ error: "A tag with this name already exists." }, 400))
    await expect(createTagInline(supabase, "Blue", "blue")).resolves.toEqual({
      ok: false,
      message: "A tag with this name already exists.",
    })
    fetchMock.mockResolvedValue(json({ error: "Unauthorized" }, 401))
    await expect(createTagInline(supabase, "Blue", "blue")).resolves.toEqual({ ok: false, message: null })
    expect((supabase as unknown as { from: ReturnType<typeof vi.fn> }).from).not.toHaveBeenCalled()
  })
})
