import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const src = readFileSync(join(__dirname, "search-results-client.tsx"), "utf8")

describe("search results client data access", () => {
  it("reads items and tags through the search slice, never with direct table queries", () => {
    expect(src).toContain('from "@/lib/data/search/client"')
    expect(src).toContain("getSearchBrowserReads(supabase)")
    expect(src).not.toMatch(/\.from\("items"\)/)
    expect(src).not.toMatch(/\.from\("tags"\)/)
  })

  it("loads the matching items both on search and after a save, with the raw query text", () => {
    const calls = src.match(/searchReads\s*\.searchItems\(user\.id, q\)/g) ?? []
    expect(calls).toHaveLength(2)
    expect(src).toContain("searchReads.listTags(user.id)")
  })

  it("still filters by value, date and tags in the browser after loading", () => {
    for (const field of [
      "current_value",
      "acquisition_price",
      "acquisition_date",
      "includeSet",
      "excludeSet",
      "colorSet",
    ]) {
      expect(src).toContain(field)
    }
  })

  it("shows no results when the search request fails", () => {
    expect(src).toMatch(/console\.error\("Error searching items:", error\)\s*setItems\(\[\]\)/)
  })
})
