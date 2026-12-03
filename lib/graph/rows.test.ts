import { describe, expect, it } from "vitest"
import { byPositionThenId, compareEpochPairs, compareNullsLast } from "./rows"

describe("row orders", () => {
  it("sorts by position with nulls last, the id breaking ties", () => {
    const rows = [
      { id: "c", position: null },
      { id: "b", position: 2 },
      { id: "a", position: 2 },
      { id: "d", position: 0.5 },
      { id: "e" },
    ]
    expect(
      rows
        .slice()
        .sort(byPositionThenId)
        .map((row) => row.id)
    ).toEqual(["d", "a", "b", "c", "e"])
  })

  it("compares epoch pairs by seconds, then nanoseconds, nulls last", () => {
    expect(compareEpochPairs([10, 5], [10, 6])).toBeLessThan(0)
    expect(compareEpochPairs([-1, 999], [0, 0])).toBeLessThan(0)
    expect(compareEpochPairs([3, 0], [3, 0])).toBe(0)
    expect(compareEpochPairs([null, null], [0, 0])).toBeGreaterThan(0)
    expect(compareNullsLast(null, 1)).toBeGreaterThan(0)
  })
})
