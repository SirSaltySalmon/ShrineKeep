import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getSearchBrowserReads } from "./client"

/** A minimal PostgREST builder that records the calls the search page makes. */
function fakeSupabase(result: { data: unknown; error: unknown }) {
  const calls: unknown[][] = []
  const builder: Record<string, unknown> = {}
  for (const method of ["select", "eq", "or", "order"]) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args])
      return builder
    }
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject)
  const client = {
    from: (table: string) => {
      calls.push(["from", table])
      return builder
    },
  }
  return { client: client as never, calls }
}

describe("search browser reads", () => {
  const previous = process.env.NEXT_PUBLIC_DATA_BACKEND
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (previous === undefined) delete process.env.NEXT_PUBLIC_DATA_BACKEND
    else process.env.NEXT_PUBLIC_DATA_BACKEND = previous
  })

  describe("supabase mode (default): the same direct queries as before", () => {
    beforeEach(() => {
      delete process.env.NEXT_PUBLIC_DATA_BACKEND
    })

    it("items: owned, non-wishlist, ilike on name or description, by position", async () => {
      const { client, calls } = fakeSupabase({ data: [{ id: "i1" }], error: null })
      await expect(getSearchBrowserReads(client).searchItems("u1", "  Ring ")).resolves.toEqual([{ id: "i1" }])
      expect(calls[0]).toEqual(["from", "items"])
      expect(String(calls[1][1])).toContain("photos (*)")
      expect(String(calls[1][1])).toContain("tag:tags (*)")
      expect(calls.slice(2)).toEqual([
        ["eq", "user_id", "u1"],
        ["eq", "is_wishlist", false],
        ["or", "name.ilike.%Ring%,description.ilike.%Ring%"],
        ["order", "position", { ascending: true }],
      ])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("items: no or() filter for a blank term; errors reject", async () => {
      const { client, calls } = fakeSupabase({ data: null, error: { message: "boom" } })
      await expect(getSearchBrowserReads(client).searchItems("u1", "  ")).rejects.toEqual({ message: "boom" })
      expect(calls.map((call) => call[0])).not.toContain("or")
    })

    it("tags: the user's tags, an error gives none", async () => {
      const ok = fakeSupabase({ data: [{ id: "t1" }], error: null })
      await expect(getSearchBrowserReads(ok.client).listTags("u1")).resolves.toEqual([{ id: "t1" }])
      expect(ok.calls).toEqual([
        ["from", "tags"],
        ["select", "*"],
        ["eq", "user_id", "u1"],
      ])
      const failed = fakeSupabase({ data: null, error: { message: "boom" } })
      await expect(getSearchBrowserReads(failed.client).listTags("u1")).resolves.toEqual([])
    })
  })

  describe("neo4j mode: the data routes", () => {
    beforeEach(() => {
      process.env.NEXT_PUBLIC_DATA_BACKEND = "neo4j"
    })

    it("items: GET /api/data/search/items with the trimmed term and no user id", async () => {
      fetchMock.mockImplementation(async () => new Response(JSON.stringify([{ id: "i1" }]), { status: 200 }))
      const { client, calls } = fakeSupabase({ data: [], error: null })
      await expect(getSearchBrowserReads(client).searchItems("u1", " 50% & *x ")).resolves.toEqual([{ id: "i1" }])
      const url = String(fetchMock.mock.calls[0][0])
      expect(url.startsWith("/api/data/search/items?")).toBe(true)
      expect(new URLSearchParams(url.split("?")[1]).get("q")).toBe("50% & *x")
      expect(url).not.toContain("u1")
      expect(calls).toEqual([])

      await getSearchBrowserReads(client).searchItems("u1", "")
      expect(fetchMock.mock.calls[1][0]).toBe("/api/data/search/items")
    })

    it("items: a failed request rejects so the page shows no results", async () => {
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Invalid search" }), { status: 400 }))
      const { client } = fakeSupabase({ data: [], error: null })
      await expect(getSearchBrowserReads(client).searchItems("u1", "a,b")).rejects.toThrow("Invalid search")
    })

    it("tags: the dashboard tags route, an error gives none", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{ id: "t1" }]), { status: 200 }))
      const { client } = fakeSupabase({ data: [], error: null })
      await expect(getSearchBrowserReads(client).listTags("u1")).resolves.toEqual([{ id: "t1" }])
      expect(fetchMock.mock.calls[0][0]).toBe("/api/data/dashboard/tags")
      fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }))
      const spy = vi.spyOn(console, "error").mockImplementation(() => {})
      await expect(getSearchBrowserReads(client).listTags("u1")).resolves.toEqual([])
      expect(spy).toHaveBeenCalled()
      spy.mockRestore()
    })
  })
})
