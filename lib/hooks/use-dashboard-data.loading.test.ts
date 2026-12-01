import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

function source(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
}

describe("dashboard loading semantics", () => {
  const src = source("./use-dashboard-data.ts")
  const folderLoading = src.slice(src.indexOf("const folderLoading ="), src.indexOf("const setUserTags"))

  it("shows the skeleton only while a view has no data, not during a background refetch", () => {
    expect(folderLoading).toContain("itemsQuery.isLoading")
    // A search in the same box still covers the previous results.
    expect(folderLoading).toContain("itemsQuery.isPlaceholderData")
    expect(folderLoading).toContain("unacquiredQuery.isLoading")
    expect(folderLoading).toContain("ownerSharingQuery.isPending")
    // The boxes term is someone else's to change; no other term may wait on a fetch.
    const fetchingTerms = folderLoading.match(/\w+\.isFetching/g) ?? []
    expect(fetchingTerms).toEqual(["boxesQuery.isFetching"])
  })
})

describe("stats query keys", () => {
  const hooks = ["./use-stats-snapshot.ts", "./use-box-stats.ts", "./use-box-sparklines.ts"]

  it("are keyed by owner, with no refresh counter", () => {
    for (const hook of hooks) {
      const src = source(hook)
      expect(src).not.toContain("refreshKey")
      expect(src).toMatch(/queryKey: (statsSnapshotKey|boxStatsKey|boxSparklinesKey)\(ownerId/)
    }
    const keys = source("../dashboard/query-keys.ts")
    expect(keys).toContain("statsSnapshotKey = (ownerId")
  })

  it("are no longer bumped by the dashboard, which invalidates them instead", () => {
    const dashboard = source("../../app/dashboard/dashboard-client.tsx")
    expect(dashboard).not.toContain("statsRefreshKey")
    expect(dashboard).toContain("invalidateStats()")
    const dnd = source("./use-dashboard-dnd.ts")
    expect(dnd).not.toContain("bumpStatsRefreshKey")
    expect(dnd).toContain("invalidateCollectionStats(queryClient)")
  })
})
