import { describe, expect, it } from "vitest"
import { countChildBoxesByParent, countDescendantsById } from "@/lib/sharing/box-editor"
import type { Box } from "@/lib/types"
import {
  boxTreeFolder,
  boxTreePath,
  boxTreeResponse,
  boxTreeResultFromResponse,
  buildBoxTree,
  compareBoxes,
  indexBoxTree,
} from "./box-tree"

function box(id: string, parent: string | null, position: number | null, created = "2026-01-01T00:00:00+00:00"): Box {
  return {
    id,
    user_id: "owner",
    parent_box_id: parent ?? undefined,
    name: id,
    position: position as number,
    created_at: created,
    updated_at: created,
    // Columns `normalizeBox` reads sharing from.
    ...({ public_visible: false } as Record<string, unknown>),
  }
}

// Cards > Promos > Jumbo, Cards > Sleeves; Coins > Euro, Dollar; Figures.
const rows: Box[] = [
  box("figures", null, 2),
  box("cards", null, 0),
  box("coins", null, 1),
  box("promos", "cards", 0),
  box("sleeves", "cards", 1),
  box("jumbo", "promos", 0),
  box("dollar", "coins", 1),
  box("euro", "coins", 0),
]

describe("box tree", () => {
  it("lists each folder's boxes by position, then created_at, then id, with nulls last", () => {
    const tree = buildBoxTree(
      [
        ...rows,
        box("late", null, null),
        box("tie-b", null, 5, "2026-01-01T00:00:00+00:00"),
        box("tie-a", null, 5, "2026-01-01T00:00:00+00:00"),
        box("tie-early", null, 5, "2025-12-31T00:00:00+00:00"),
      ],
      "4"
    )
    const index = indexBoxTree(tree)
    expect(boxTreeFolder(index, null).map((b) => b.id)).toEqual([
      "cards",
      "coins",
      "figures",
      "tie-early",
      "tie-a",
      "tie-b",
      "late",
    ])
    expect(boxTreeFolder(index, "coins").map((b) => b.id)).toEqual(["euro", "dollar"])
    expect(boxTreeFolder(index, "figures")).toEqual([])
    expect(index.revision).toBe("4")
  })

  it("gives the same counts as the per-folder reads", () => {
    const index = indexBoxTree(buildBoxTree(rows, null))
    expect(index.descendantCounts).toEqual(countDescendantsById(rows))
    expect(index.childBoxCounts).toEqual(countChildBoxesByParent(rows))
    expect(index.descendantCounts.cards).toBe(3)
    expect(boxTreeFolder(index, null).map((b) => b.descendant_count)).toEqual([3, 2, 0])
  })

  it("gives the path root first, and nothing for an unknown box", () => {
    const index = indexBoxTree(buildBoxTree(rows, null))
    expect(boxTreePath(index, "jumbo").map((b) => b.id)).toEqual(["cards", "promos", "jumbo"])
    expect(boxTreePath(index, "cards").map((b) => b.id)).toEqual(["cards"])
    expect(boxTreePath(index, "missing")).toEqual([])
    expect(boxTreePath(index, null)).toEqual([])
  })

  it("stops on a cycle", () => {
    const index = indexBoxTree(buildBoxTree([box("a", "b", 0), box("b", "a", 0)], null))
    expect(boxTreePath(index, "a").map((b) => b.id)).toEqual(["b", "a"])
    expect(index.descendantCounts).toEqual(countDescendantsById([box("a", "b", 0), box("b", "a", 0)]))
  })

  it("normalizes once, and derivation keeps a patched sharing", () => {
    const tree = buildBoxTree(rows, "1")
    expect(tree.boxes[0].sharing).toBeDefined()
    const patchedSharing = { ...tree.boxes[1].sharing!, __patched: true } as unknown as Box["sharing"]
    const patched = {
      ...tree,
      boxes: tree.boxes.map((b) => (b.id === "cards" ? { ...b, sharing: patchedSharing } : b)),
    }
    const index = indexBoxTree(patched)
    expect(index.byId.get("cards")?.sharing).toBe(patchedSharing)
    expect(boxTreeFolder(index, null)[0].sharing).toBe(patchedSharing)
    expect(boxTreePath(index, "jumbo")[0].sharing).toBe(patchedSharing)
  })

  it("indexes the same tree once, so folder lists keep their identity", () => {
    const tree = buildBoxTree(rows, null)
    expect(indexBoxTree(tree)).toBe(indexBoxTree(tree))
    expect(boxTreeFolder(indexBoxTree(tree), "coins")).toBe(boxTreeFolder(indexBoxTree(tree), "coins"))
  })

  it("orders boxes without a position last", () => {
    expect(compareBoxes({ id: "a", position: null }, { id: "b", position: 3 })).toBe(1)
    expect(compareBoxes({ id: "a", position: 3 }, { id: "b", position: null })).toBe(-1)
  })

  it("round-trips the route's answer", () => {
    expect(boxTreeResultFromResponse(boxTreeResponse({ status: "ok", revision: "2", boxes: rows }))).toEqual({
      status: "ok",
      revision: "2",
      boxes: rows,
    })
    expect(boxTreeResultFromResponse(boxTreeResponse({ status: "unchanged" }))).toEqual({ status: "unchanged" })
    expect(boxTreeResultFromResponse(boxTreeResponse({ status: "too-large" }))).toEqual({ status: "too-large" })
    expect(() => boxTreeResultFromResponse({ error: "x" })).toThrow()
  })
})
