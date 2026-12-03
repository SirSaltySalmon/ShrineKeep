import { beforeEach, describe, expect, it, vi } from "vitest"
import { loadDashboardRootData } from "./load-dashboard-root"

const { mockGetDashboardData, reads } = vi.hoisted(() => ({
  mockGetDashboardData: vi.fn(),
  reads: { loadRoot: vi.fn(), loadBoxTree: vi.fn() },
}))

vi.mock("@/lib/data/dashboard", () => ({
  getDashboardData: mockGetDashboardData,
}))

const box = (id: string, parent: string | null) => ({
  id,
  user_id: "u1",
  parent_box_id: parent,
  name: id,
  position: 0,
  created_at: "2026-01-01T00:00:00+00:00",
  updated_at: "2026-01-01T00:00:00+00:00",
})

describe("loadDashboardRootData", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDashboardData.mockReturnValue(reads)
  })

  it("returns the normalized tree and when it was read", async () => {
    const rows = [box("a", null), box("b", "a")]
    reads.loadRoot.mockResolvedValue({
      boxes: [rows[0]],
      items: [],
      tags: [],
      descendantCounts: { a: 1, b: 0 },
      childBoxCounts: { root: 1, a: 1 },
      boxTree: { revision: "4", boxes: rows },
    })
    const before = Date.now()
    const data = await loadDashboardRootData({} as never, "u1")
    expect(data.loadFailed).toBe(false)
    expect(data.serverRenderedAt).toBeGreaterThanOrEqual(before)
    expect(data.serverRenderedAt).toBeLessThanOrEqual(Date.now())
    expect(data.boxTree?.revision).toBe("4")
    expect(data.boxTree?.boxes.map((row) => row.id)).toEqual(["a", "b"])
    expect(data.boxTree?.boxes[0].sharing).toBeDefined()
    expect(data.initialBoxes[0].descendant_count).toBe(1)
    expect(reads.loadBoxTree).not.toHaveBeenCalled()
  })

  it("null tree when the store says it is too large", async () => {
    reads.loadRoot.mockResolvedValue({
      boxes: [],
      items: [],
      tags: [],
      descendantCounts: {},
      childBoxCounts: { root: 0 },
      boxTree: null,
    })
    const data = await loadDashboardRootData({} as never, "u1")
    expect(data.boxTree).toBeNull()
    expect(data.loadFailed).toBe(false)
  })

  it("leaves the tree unknown, not too large, when the store could not read it", async () => {
    reads.loadRoot.mockResolvedValue({
      boxes: [],
      items: [],
      tags: [],
      descendantCounts: {},
      childBoxCounts: { root: 0 },
    })
    const data = await loadDashboardRootData({} as never, "u1")
    expect(data.boxTree).toBeUndefined()
    expect(data.loadFailed).toBe(false)
    expect(reads.loadBoxTree).not.toHaveBeenCalled()
  })

  it("flags a failed read and renders empty", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    reads.loadRoot.mockRejectedValue(new Error("down"))
    const data = await loadDashboardRootData({} as never, "u1")
    expect(data.loadFailed).toBe(true)
    expect(data.boxTree).toBeUndefined()
    expect(data.initialBoxes).toEqual([])
    expect(data.initialItems).toEqual([])
    expect(data.childBoxCounts).toEqual({ root: 0 })
  })
})
