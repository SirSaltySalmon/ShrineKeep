import { describe, expect, it } from "vitest"
import { isRfcUuid, isUuid } from "./ids"

const V4 = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const NIL_LIKE = "00000000-0000-0000-0000-000000000000"

describe("isUuid", () => {
  it("accepts canonical UUIDs in either case", () => {
    expect(isUuid(V4)).toBe(true)
    expect(isUuid(V4.toUpperCase())).toBe(true)
    expect(isUuid(NIL_LIKE)).toBe(true)
  })

  it.each([undefined, null, 42, "", "item-1", `${V4} `, `{${V4}}`, V4.replace(/-/g, ""), `${V4}0`])(
    "rejects %j",
    (value) => {
      expect(isUuid(value)).toBe(false)
    }
  )
})

describe("isRfcUuid", () => {
  it("accepts version 1-5 UUIDs with the RFC variant", () => {
    expect(isRfcUuid(V4)).toBe(true)
    expect(isRfcUuid("7a2c1d1e-8a3b-1c2d-af0f-1a2b3c4d5e6f")).toBe(true)
  })

  it("rejects ids that only look like UUIDs", () => {
    expect(isRfcUuid(NIL_LIKE)).toBe(false)
    expect(isRfcUuid("6f1c1d1e-8a3b-6c2d-9e0f-1a2b3c4d5e6f")).toBe(false) // version 6
    expect(isRfcUuid("6f1c1d1e-8a3b-4c2d-7e0f-1a2b3c4d5e6f")).toBe(false) // variant 0
    expect(isRfcUuid(42)).toBe(false)
  })
})
