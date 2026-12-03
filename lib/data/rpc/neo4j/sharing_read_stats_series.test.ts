import { describe, expect, it } from "vitest"
import {
  buildStatsPayload,
  chooseBucket,
  dayFromCivil,
  formatDay,
  parseDay,
  statsBuckets,
} from "./sharing_read_stats_series"

const day = (value: string) => parseDay(value) as number

describe("sharing_read_stats calendar", () => {
  it("round-trips dates, including leap days and small years", () => {
    expect(dayFromCivil(1970, 1, 1)).toBe(0)
    for (const value of ["2024-02-29", "2000-02-29", "1900-03-01", "0099-12-31", "2026-12-01"]) {
      expect(formatDay(day(value))).toBe(value)
    }
    expect(parseDay("2023-02-29")).toBeNull()
    expect(parseDay("1900-02-29")).toBeNull()
    expect(parseDay("2024-13-01")).toBeNull()
    expect(parseDay("2024-1-01")).toBeNull()
    // Neo4j prints BC years signed, astronomically: year 0 is 1 BC.
    expect(parseDay("-0001-12-31")).toBe(dayFromCivil(0, 1, 1) - 1)
  })

  it("picks the bucket size as the SQL does", () => {
    expect(chooseBucket(day("2024-01-01"), day("2024-12-31")).bucket).toBe("day") // 366 days
    expect(chooseBucket(day("2023-01-01"), day("2024-01-01")).bucket).toBe("day") // 366 days
    expect(chooseBucket(day("2023-01-01"), day("2024-01-02")).bucket).toBe("month")
    expect(chooseBucket(day("1995-01-01"), day("2025-06-30")).bucket).toBe("month") // 366 months
    expect(chooseBucket(day("1994-12-31"), day("2025-06-30")).bucket).toBe("year")
    expect(chooseBucket(day("1000-05-05"), day("2026-03-01"))).toEqual({ bucket: "year", start: day("1661-01-01") })
  })

  it("ends month and year buckets at their last day or the range end", () => {
    expect(
      statsBuckets(day("2024-01-31"), day("2024-03-15"), "month").map((b) => [formatDay(b.date), formatDay(b.asOf)])
    ).toEqual([
      ["2024-01-01", "2024-01-31"],
      ["2024-02-01", "2024-02-29"],
      ["2024-03-01", "2024-03-15"],
    ])
    expect(
      statsBuckets(day("2023-06-01"), day("2024-02-02"), "year").map((b) => [formatDay(b.date), formatDay(b.asOf)])
    ).toEqual([
      ["2023-01-01", "2023-12-31"],
      ["2024-01-01", "2024-02-02"],
    ])
  })

  it("sums in cents and values items as of each bucket", () => {
    const today = day("2024-01-05")
    const payload = buildStatsPayload(
      [
        { currentValue: 10, acquisitionPrice: 20, acquisitionDay: day("2024-01-02"), points: [] },
        {
          currentValue: 30,
          acquisitionPrice: null,
          acquisitionDay: null,
          points: [{ day: day("2024-01-03"), value: 7 }],
        },
      ],
      day("2024-01-01"),
      day("2024-01-06"),
      today
    )
    expect(payload.currentValue).toBe(0.4)
    expect(payload.totalAcquisition).toBe(0.2)
    // No-history item at its current value every day; the other at 0 before its first point, then the point, then the point still.
    expect(payload.valueHistory.map((p) => p.value)).toEqual([0.1, 0.1, 0.17, 0.17, 0.17, 0.17])
    expect(payload.acquisitionHistory.map((p) => p.cumulativeAcquisition)).toEqual([0, 0.2, 0.2, 0.2, 0.2, 0.2])
  })
})
