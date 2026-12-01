import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { fetchBoxTree } from "./use-dashboard-data"
import type { BoxTree } from "@/lib/dashboard/box-tree"
import type { Box } from "@/lib/types"

describe("dashboard folder load includes box editor sharing", () => {
  const src = readFileSync(
    fileURLToPath(new URL("./use-dashboard-data.ts", import.meta.url)),
    "utf8",
  )
  // The browser's Supabase queries live in the dashboard data slice (supabase mode).
  const supabaseSrc = readFileSync(
    fileURLToPath(new URL("../data/dashboard/supabase.ts", import.meta.url)),
    "utf8",
  )
  const folderBoxesSrc = supabaseSrc.slice(
    supabaseSrc.indexOf("async listFolderBoxes("),
    supabaseSrc.indexOf("async listFolderItems("),
  )

  it("loads descendant counts with the folder boxes query", () => {
    expect(src).toContain("getDashboardBrowserReads")
    expect(src).toContain("reads.listFolderBoxes(")
    expect(src).toContain("normalizeBox")
    expect(folderBoxesSrc).toContain('select("id, parent_box_id")')
    expect(folderBoxesSrc).toContain("countDescendantsById")
  })

  it("derives child-box counts from the same tree read, with no extra request", () => {
    expect(folderBoxesSrc).toContain("countChildBoxesByParent(tree.data ?? [])")
    // One tree read per folder load: the counts must not add a second.
    expect(folderBoxesSrc.split('select("id, parent_box_id")')).toHaveLength(2)
    expect(src).toContain("childBoxCounts: folder.childBoxCounts")
  })

  it("keeps the boneyard folder skeleton up until owner sharing is ready", () => {
    expect(src).toContain("ownerSharingQuery.isPending")
    expect(src).toContain("/api/settings/profile")
  })
})

describe("dashboard box tree", () => {
  const src = readFileSync(
    fileURLToPath(new URL("./use-dashboard-data.ts", import.meta.url)),
    "utf8",
  )
  const row = { id: "a", user_id: "u", name: "A", position: 0, created_at: "", updated_at: "" } as Box

  it("derives the folder from one cached tree and keeps the per-folder read as the fallback", () => {
    expect(src).toContain("queryKey: treeKey")
    expect(src).toContain("dashboardKeys.tree(userId)")
    expect(src).toContain("enabled: queryEnabled && !treeHasView && !treeWaiting")
    expect(src).toContain("boxTreeFolder(treeIndex, currentBoxId)")
    // Only the boxes term of folderLoading follows the tree.
    expect(src).toMatch(/const folderLoading =\s*boxesPending \|\|/)
  })

  it("refreshes the tree, not each folder, after a box write", () => {
    const loadBoxes = src.slice(src.indexOf("const loadBoxes = async"), src.indexOf("const loadItems = async"))
    expect(loadBoxes).toContain("queryClient.invalidateQueries({ queryKey: treeKey })")
    expect(loadBoxes).toContain("treeRefused ? undefined")
    expect(src).toContain("queryClient.setQueryData(treeKey")
  })

  it("sends the held revision and keeps the same tree when it is unchanged", async () => {
    const held: BoxTree = { revision: "5", boxes: [row] }
    const read = vi.fn(async () => ({ status: "unchanged" as const }))
    expect(await fetchBoxTree(read, held)).toBe(held)
    expect(read).toHaveBeenCalledWith("5")
  })

  it("normalizes a new tree once, and gives null when it is too large", async () => {
    const fresh = await fetchBoxTree(async () => ({ status: "ok", revision: "6", boxes: [row] }), undefined)
    expect(fresh?.revision).toBe("6")
    expect(fresh?.boxes[0].sharing).toBeDefined()
    expect(await fetchBoxTree(async () => ({ status: "too-large" }), undefined)).toBeNull()
  })

  it("asks again for the rows when told unchanged without holding a tree", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ status: "unchanged" })
      .mockResolvedValueOnce({ status: "ok", revision: "2", boxes: [] })
    expect((await fetchBoxTree(read, undefined))?.revision).toBe("2")
    expect(read).toHaveBeenLastCalledWith(null)
  })
})
