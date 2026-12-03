import { describe, expect, it } from "vitest"
import {
  mapBox,
  mapBoxPlain,
  mapItem,
  mapItemPlain,
  mapPhoto,
  mapPhotoPlain,
  mapTag,
  mapTagPlain,
  mapValuePoint,
  mapValuePointPlain,
  pgTimestamp,
  pgTimestampFromPair,
  plainProjection,
} from "./mappers"
import { readRows } from "./tx"

/**
 * The plain-value mappers must give exactly what the node-based ones give.
 * Each case builds a property map in the database (no data is written),
 * returns it whole and through `plainProjection`, and compares the two
 * mappings.
 */

const INSTANTS = [
  "2026-01-02T03:04:05Z", // whole second
  "2026-01-02T03:04:05.1Z", // trailing zeros dropped
  "2026-01-02T03:04:05.123456Z", // microseconds
  "2026-01-02T03:04:05.123456789Z", // nanoseconds, truncated to microseconds
  "2026-01-02T05:04:05.5+02:00", // another offset, printed in UTC
  "1969-12-31T23:59:59.999999Z", // before 1970: negative epoch seconds
  "1900-06-15T12:00:00.000001Z",
]

async function both(
  label: "Box" | "Item" | "Tag" | "Photo" | "ValuePoint",
  map: string,
  params: Record<string, unknown>
) {
  const [row] = await readRows(`WITH ${map} AS m RETURN m AS node, ${plainProjection("m", label)} AS plain`, params)
  return { node: row.node, plain: row.plain }
}

describe("plain-value mappers match the node mappers", () => {
  it.each(INSTANTS)("timestamps: %s", async (instant) => {
    const { node, plain } = await both(
      "Box",
      "{id: 'b', user_id: 'u', name: 'n', created_at: datetime($at), updated_at: datetime($at)}",
      { at: instant }
    )
    const fromNode = mapBox(node, "p")
    expect(mapBoxPlain(plain, "p")).toEqual(fromNode)
    expect(
      pgTimestampFromPair([
        (plain as { created_at: number[] }).created_at[0],
        (plain as { created_at: number[] }).created_at[1],
      ])
    ).toBe(pgTimestamp((node as { created_at: unknown }).created_at))
  })

  it("items with every column, and with the nullable ones absent", async () => {
    const full = await both(
      "Item",
      `{id: 'i', user_id: 'u', name: 'n', description: 'd', current_value: 1.5, acquisition_date: date('1999-02-03'),
        acquisition_price: 2.25, is_wishlist: false, position: 3, created_at: datetime($at), updated_at: datetime($at)}`,
      { at: INSTANTS[2] }
    )
    expect(mapItemPlain(full.plain, "b", null)).toEqual(mapItem(full.node, "b", null))
    const sparse = await both("Item", "{id: 'i', user_id: 'u', name: 'n', is_wishlist: true}", {})
    const mapped = mapItemPlain(sparse.plain, null, "w")
    expect(mapped).toEqual(mapItem(sparse.node, null, "w"))
    expect(mapped).not.toHaveProperty("created_at")
    expect(mapped.acquisition_date).toBeNull()
  })

  it("tags, photos and value points", async () => {
    const tag = await both(
      "Tag",
      "{id: 't', user_id: 'u', name: 'n', color: 'red', created_at: datetime($at), updated_at: datetime($at)}",
      {
        at: INSTANTS[3],
      }
    )
    expect(mapTagPlain(tag.plain)).toEqual(mapTag(tag.node))
    const photo = await both("Photo", "{id: 'p', url: 'x', is_thumbnail: true, uploaded_at: datetime($at)}", {
      at: INSTANTS[4],
    })
    expect(mapPhotoPlain(photo.plain, "i")).toEqual(mapPhoto(photo.node, "i"))
    const point = await both("ValuePoint", "{id: 'v', value: 9.99, recorded_at: datetime($at)}", { at: INSTANTS[5] })
    expect(mapValuePointPlain(point.plain, "i")).toEqual(mapValuePoint(point.node, "i"))
  })

  it("a null pair is a null timestamp", () => {
    expect(pgTimestampFromPair([null, null])).toBeNull()
    expect(pgTimestampFromPair(null)).toBeNull()
  })
})
