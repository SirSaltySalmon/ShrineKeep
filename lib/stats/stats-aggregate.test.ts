import { describe, expect, it } from "vitest"
import { groupValueRecordsByItem, type BoxStatsItemRow, type BoxStatsValueRecord } from "./box-stats-series"
import { aggregateItems, aggregateItemsBy, aggregateSize, combineAggregates, toCents } from "./stats-aggregate"

const TODAY = "2026-07-01"

type Item = BoxStatsItemRow & { box: string }

function item(id: string, box: string, fields: Partial<BoxStatsItemRow> = {}): Item {
  return { id, box, current_value: null, acquisition_date: null, acquisition_price: null, ...fields }
}

function record(itemId: string, recordedAt: string, value: number): BoxStatsValueRecord {
  return { item_id: itemId, recorded_at: recordedAt, value }
}

describe("toCents", () => {
  it("rounds to whole cents and treats what is not a number as 0", () => {
    expect(toCents(80.25)).toBe(8025)
    expect(toCents("60.25")).toBe(6025)
    expect(toCents(0.1 + 0.2)).toBe(30)
    expect(toCents(null)).toBe(0)
    expect(toCents("abc")).toBe(0)
  })
})

describe("aggregateItems", () => {
  it("turns a history into the change on each day, taking the last record of a day", () => {
    const items = [item("a", "x", { current_value: 30, acquisition_date: "2026-01-05", acquisition_price: 12.5 })]
    const records = groupValueRecordsByItem([
      record("a", "2026-01-05T08:00:00+00:00", 10),
      record("a", "2026-01-05T20:00:00+00:00", 14),
      record("a", "2026-02-01T00:00:00+00:00", 30),
    ])
    expect(aggregateItems(items, records, TODAY)).toEqual({
      items: 1,
      currentValue: 3000,
      totalAcquisition: 1250,
      base: 0,
      days: [
        ["2026-01-05", 1400],
        ["2026-02-01", 1600],
      ],
      acquisitions: [["2026-01-05", 1250]],
    })
  })

  it("keeps a day whose changes cancel out, because it is still a point on the chart", () => {
    const items = [item("a", "x", { current_value: 5 }), item("b", "x", { current_value: 5 })]
    const records = groupValueRecordsByItem([
      record("a", "2026-01-01T00:00:00+00:00", 10),
      record("b", "2026-01-01T00:00:00+00:00", 10),
      record("a", "2026-03-01T00:00:00+00:00", 15),
      record("b", "2026-03-01T00:00:00+00:00", 5),
    ])
    const aggregate = aggregateItems(items, records, TODAY)
    expect(aggregate.days).toEqual([
      ["2026-01-01", 2000],
      ["2026-03-01", 0],
    ])
    expect(combineAggregates([aggregate], TODAY).valueHistory).toEqual([
      { date: "2026-01-01", value: 20 },
      { date: "2026-03-01", value: 20 },
      { date: TODAY, value: 20 },
    ])
  })

  it("counts an item with no history on every day, as the base", () => {
    const aggregate = aggregateItems([item("a", "x", { current_value: 7.5 })], new Map(), TODAY)
    expect(aggregate).toMatchObject({ items: 1, base: 750, days: [] })
    expect(combineAggregates([aggregate], TODAY).valueHistory).toEqual([{ date: TODAY, value: 7.5 }])
  })

  it("counts an item whose history starts in the future at its current value from today until then", () => {
    const items = [item("a", "x", { current_value: 40 })]
    const records = groupValueRecordsByItem([record("a", "2026-08-01T00:00:00+00:00", 55)])
    const aggregate = aggregateItems(items, records, TODAY)
    expect(aggregate.days).toEqual([
      [TODAY, 4000],
      ["2026-08-01", 1500],
    ])
    expect(combineAggregates([aggregate], TODAY).valueHistory).toEqual([
      { date: TODAY, value: 40 },
      { date: "2026-08-01", value: 55 },
    ])
  })

  it("counts an item as 0 before a history that starts in the past", () => {
    const items = [item("a", "x", { current_value: 9 }), item("b", "x", { current_value: 9 })]
    const records = groupValueRecordsByItem([
      record("a", "2026-01-01T00:00:00+00:00", 1),
      record("b", "2026-05-01T00:00:00+00:00", 2),
    ])
    expect(combineAggregates([aggregateItems(items, records, TODAY)], TODAY).valueHistory).toEqual([
      { date: "2026-01-01", value: 1 },
      { date: "2026-05-01", value: 3 },
      { date: TODAY, value: 3 },
    ])
  })
})

describe("combineAggregates", () => {
  const items = [
    item("a", "x", { current_value: 0.1, acquisition_date: "2026-01-01", acquisition_price: 0.1 }),
    item("b", "y", { current_value: 0.2, acquisition_date: "2026-01-01", acquisition_price: 0.2 }),
    item("c", "y", { current_value: 0.7, acquisition_date: "2026-02-01", acquisition_price: 0.3 }),
    item("d", "z", { current_value: 1.1 }),
  ]
  const records = groupValueRecordsByItem([
    record("a", "2026-01-10T00:00:00+00:00", 0.1),
    record("b", "2026-01-10T00:00:00+00:00", 0.2),
    record("c", "2026-03-01T00:00:00+00:00", 0.7),
  ])

  it("gives the same figures however the items are grouped", () => {
    const whole = combineAggregates([aggregateItems(items, records, TODAY)], TODAY)
    const byBox = aggregateItemsBy(items, records, TODAY, (each) => each.box)
    expect(Object.keys(byBox).sort()).toEqual(["x", "y", "z"])
    expect(combineAggregates([byBox.z, byBox.x, byBox.y], TODAY)).toEqual(whole)
    expect(combineAggregates([byBox.y, byBox.z, byBox.x], TODAY)).toEqual(whole)
  })

  it("is exact where floating-point sums are not", () => {
    const stats = combineAggregates([aggregateItems(items, records, TODAY)], TODAY)
    // 0.1 + 0.2 + 1.1 is 1.4000000000000001 in floating point.
    expect(stats.valueHistory).toEqual([
      { date: "2026-01-10", value: 1.4 },
      { date: "2026-03-01", value: 2.1 },
      { date: TODAY, value: 2.1 },
    ])
    expect(stats.currentValue).toBe(2.1)
    expect(stats.totalAcquisition).toBe(0.6)
    expect(stats.acquisitionHistory).toEqual([
      { date: "2026-01-01", cumulativeAcquisition: 0.3 },
      { date: "2026-02-01", cumulativeAcquisition: 0.6 },
    ])
  })

  it("has no series for a scope with no items", () => {
    expect(combineAggregates([], TODAY)).toEqual({
      valueHistory: [],
      acquisitionHistory: [],
      currentValue: 0,
      totalAcquisition: 0,
    })
  })

  it("counts its size in days and acquisition dates", () => {
    expect(aggregateSize(aggregateItems(items, records, TODAY))).toBe(4)
  })
})
