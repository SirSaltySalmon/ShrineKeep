import { describe, expect, it, vi } from "vitest"
import type { DashboardBrowserReads } from "@/lib/data/dashboard/client"
import { dashboardKeys } from "@/lib/dashboard/query-keys"
import { folderItemsQueryOptions, folderUnacquiredQueryOptions } from "./dashboard-folder-queries"

function fakeReads() {
  return {
    listFolderBoxes: vi.fn(),
    listFolderItems: vi.fn(async () => [{ id: "i1", name: "One" }]),
    listWishlistForBox: vi.fn(async () => [{ id: "w1", name: "Wish" }]),
    listTags: vi.fn(),
  } as unknown as DashboardBrowserReads & {
    listFolderItems: ReturnType<typeof vi.fn>
    listWishlistForBox: ReturnType<typeof vi.fn>
  }
}

describe("folder query factories", () => {
  it("use the dashboard keys", () => {
    const reads = fakeReads()
    expect(folderItemsQueryOptions(reads, "u1", "b1", "cat").queryKey).toEqual(
      dashboardKeys.items("u1", "b1", "cat"),
    )
    expect(folderItemsQueryOptions(reads, "u1", null, "").queryKey).toEqual(
      dashboardKeys.items("u1", "root", ""),
    )
    expect(folderUnacquiredQueryOptions(reads, "u1", "b1").queryKey).toEqual(
      dashboardKeys.unacquired("u1", "b1"),
    )
  })

  it("carry only a key and a read", () => {
    const reads = fakeReads()
    expect(Object.keys(folderItemsQueryOptions(reads, "u1", "b1", "")).sort()).toEqual(["queryFn", "queryKey"])
    expect(Object.keys(folderUnacquiredQueryOptions(reads, "u1", "b1")).sort()).toEqual(["queryFn", "queryKey"])
  })

  it("read the folder with its search text", async () => {
    const reads = fakeReads()
    const items = await folderItemsQueryOptions(reads, "u1", "b1", "cat").queryFn()
    expect(reads.listFolderItems).toHaveBeenCalledWith("u1", "b1", "cat")
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe("i1")
  })

  it("read no wishlist at the top level", async () => {
    const reads = fakeReads()
    expect(await folderUnacquiredQueryOptions(reads, "u1", null).queryFn()).toEqual([])
    expect(reads.listWishlistForBox).not.toHaveBeenCalled()
    await folderUnacquiredQueryOptions(reads, "u1", "b1").queryFn()
    expect(reads.listWishlistForBox).toHaveBeenCalledWith("u1", "b1")
  })
})
