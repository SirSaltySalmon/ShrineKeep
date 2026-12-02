import { describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { DashboardBrowserReads } from "@/lib/data/dashboard/client"
import { dashboardKeys } from "@/lib/dashboard/query-keys"
import { folderItemsQueryOptions } from "./dashboard-folder-queries"
import { prefetchFolderData } from "./use-folder-prefetch"

function fakeReads() {
  return {
    listFolderBoxes: vi.fn(),
    listFolderItems: vi.fn(async () => [{ id: "i1", name: "One" }]),
    listWishlistForBox: vi.fn(async () => [{ id: "w1", name: "Wish" }]),
    listTags: vi.fn(),
  } as unknown as DashboardBrowserReads & {
    listFolderBoxes: ReturnType<typeof vi.fn>
    listFolderItems: ReturnType<typeof vi.fn>
    listWishlistForBox: ReturnType<typeof vi.fn>
  }
}

/** A client whose entries stay fresh for a minute, like the dashboard's defaults. */
function freshClient() {
  return new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } })
}

describe("prefetchFolderData", () => {
  it("reads a box's items and wishlist into the dashboard's entries", async () => {
    const client = freshClient()
    const reads = fakeReads()
    await prefetchFolderData(client, reads, "u1", "b1", "cat")
    expect(reads.listFolderItems).toHaveBeenCalledTimes(1)
    expect(reads.listFolderItems).toHaveBeenCalledWith("u1", "b1", "cat")
    expect(reads.listWishlistForBox).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(dashboardKeys.items("u1", "b1", "cat"))).toHaveLength(1)
    expect(client.getQueryData(dashboardKeys.unacquired("u1", "b1"))).toHaveLength(1)
  })

  it("reads the top level's items only, and never box lists", async () => {
    const client = freshClient()
    const reads = fakeReads()
    await prefetchFolderData(client, reads, "u1", null, "")
    expect(reads.listFolderItems).toHaveBeenCalledWith("u1", null, "")
    expect(reads.listWishlistForBox).not.toHaveBeenCalled()
    expect(reads.listFolderBoxes).not.toHaveBeenCalled()
  })

  it("reads once when asked twice", async () => {
    const client = freshClient()
    const reads = fakeReads()
    await prefetchFolderData(client, reads, "u1", "b1", "")
    await prefetchFolderData(client, reads, "u1", "b1", "")
    expect(reads.listFolderItems).toHaveBeenCalledTimes(1)
    expect(reads.listWishlistForBox).toHaveBeenCalledTimes(1)
  })

  it("reads nothing over fresh data", async () => {
    const client = freshClient()
    const reads = fakeReads()
    client.setQueryData(dashboardKeys.items("u1", "b1", ""), [])
    client.setQueryData(dashboardKeys.unacquired("u1", "b1"), [])
    await prefetchFolderData(client, reads, "u1", "b1", "")
    expect(reads.listFolderItems).not.toHaveBeenCalled()
    expect(reads.listWishlistForBox).not.toHaveBeenCalled()
  })

  it("reads again once the entry is invalidated", async () => {
    const client = freshClient()
    const reads = fakeReads()
    client.setQueryData(dashboardKeys.items("u1", "b1", ""), [])
    await client.invalidateQueries({ queryKey: dashboardKeys.items("u1", "b1", "") })
    await prefetchFolderData(client, reads, "u1", "b1", "")
    expect(reads.listFolderItems).toHaveBeenCalledTimes(1)
  })

  it("joins a read already in flight", async () => {
    const client = freshClient()
    const reads = fakeReads()
    const fetching = client.fetchQuery(folderItemsQueryOptions(reads, "u1", "b1", ""))
    await prefetchFolderData(client, reads, "u1", "b1", "")
    await fetching
    expect(reads.listFolderItems).toHaveBeenCalledTimes(1)
  })

  it("does nothing before the owner is known", async () => {
    const client = freshClient()
    const reads = fakeReads()
    await prefetchFolderData(client, reads, undefined, "b1", "")
    expect(reads.listFolderItems).not.toHaveBeenCalled()
  })
})
