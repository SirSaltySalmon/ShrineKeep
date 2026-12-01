import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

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
