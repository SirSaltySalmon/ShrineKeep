import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { dashboardKeys, ROOT_SCOPE } from "@/lib/dashboard/query-keys"
import { dashboardSeedEntries, seedNewQueries, seedOlderQueries, type ServerSeedEntry } from "./use-server-seed"

const RENDERED_AT = 1_000_000

function client() {
  return new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } })
}

const treeKey = dashboardKeys.tree("u1")
const tagsKey = dashboardKeys.tags("u1")

describe("server seed", () => {
  it("writes missing keys during render, dated when the server read them", () => {
    const qc = client()
    const later = seedNewQueries(qc, [{ queryKey: treeKey, data: { revision: "3", boxes: [] } }], RENDERED_AT)
    expect(later).toEqual([])
    expect(qc.getQueryData(treeKey)).toEqual({ revision: "3", boxes: [] })
    expect(qc.getQueryState(treeKey)?.dataUpdatedAt).toBe(RENDERED_AT)
  })

  it("holds back keys cached with older data, and writes them after render", () => {
    const qc = client()
    qc.setQueryData(tagsKey, ["old"], { updatedAt: RENDERED_AT - 10 })
    const entries: ServerSeedEntry[] = [{ queryKey: tagsKey, data: ["fresh"] }]
    const later = seedNewQueries(qc, entries, RENDERED_AT)
    expect(later).toEqual(entries)
    expect(qc.getQueryData(tagsKey)).toEqual(["old"])
    seedOlderQueries(qc, later, RENDERED_AT)
    expect(qc.getQueryData(tagsKey)).toEqual(["fresh"])
    expect(qc.getQueryState(tagsKey)?.dataUpdatedAt).toBe(RENDERED_AT)
  })

  it("never replaces data the browser read after the server did", () => {
    const qc = client()
    qc.setQueryData(tagsKey, ["newer"], { updatedAt: RENDERED_AT + 10 })
    const later = seedNewQueries(qc, [{ queryKey: tagsKey, data: ["server"] }], RENDERED_AT)
    expect(later).toEqual([])
    seedOlderQueries(qc, [{ queryKey: tagsKey, data: ["server"] }], RENDERED_AT)
    expect(qc.getQueryData(tagsKey)).toEqual(["newer"])
  })

  it("seeds the tree, root items, tags and sharing; root boxes only without a tree", () => {
    const base = {
      userId: "u1",
      rootBoxes: [],
      descendantCounts: {},
      childBoxCounts: { root: 0 },
      rootItems: [],
      tags: [],
      ownerSharing: { available: false } as const,
    }
    const withTree = dashboardSeedEntries({ ...base, boxTree: { revision: "1", boxes: [] } }).map((e) => e.queryKey)
    expect(withTree).toEqual([
      treeKey,
      dashboardKeys.items("u1", ROOT_SCOPE, ""),
      tagsKey,
      dashboardKeys.ownerSharing("u1"),
    ])
    const withoutTree = dashboardSeedEntries({ ...base, boxTree: null, ownerSharing: undefined }).map((e) => e.queryKey)
    expect(withoutTree).toEqual([
      dashboardKeys.boxes("u1", ROOT_SCOPE),
      dashboardKeys.items("u1", ROOT_SCOPE, ""),
      tagsKey,
    ])
    expect(dashboardSeedEntries({ ...base, userId: undefined, boxTree: null })).toEqual([])
  })
})
