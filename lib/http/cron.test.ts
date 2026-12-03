import { describe, expect, it } from "vitest"
import { isCronAuthorized } from "./cron"

describe("isCronAuthorized", () => {
  it("accepts exactly Bearer <secret>", () => {
    expect(isCronAuthorized("Bearer s3cret", "s3cret")).toBe(true)
  })

  it.each([
    ["wrong secret", "Bearer other"],
    ["secret as a prefix", "Bearer s3cretX"],
    ["prefix of the secret", "Bearer s3cre"],
    ["missing scheme", "s3cret"],
    ["other scheme", "Basic s3cret"],
    ["lower-case scheme", "bearer s3cret"],
    ["extra space", "Bearer  s3cret"],
    ["empty header", ""],
    ["no header", null],
    ["oversized header", `Bearer ${"x".repeat(2000)}`],
  ])("rejects %s", (_label, header) => {
    expect(isCronAuthorized(header, "s3cret")).toBe(false)
  })

  it("never authorizes when no secret is configured", () => {
    expect(isCronAuthorized("Bearer ", "")).toBe(false)
    expect(isCronAuthorized("Bearer undefined", undefined)).toBe(false)
    expect(isCronAuthorized(null, undefined)).toBe(false)
  })
})
