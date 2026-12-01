import { describe, expect, it } from "vitest"
import { ilikeToRegex, searchConditions, searchRegexes, SearchTermRejectedError } from "./postgrest-ilike"

function matches(pattern: string, value: string): boolean {
  // Neo4j's `=~` is a whole-string Java regex; JavaScript (without the `u` flag, which
  // refuses `\%`) is close enough for these ASCII cases.
  const regex = ilikeToRegex(pattern)
  if (regex === null) return false
  const source = regex.replace(/^\(\?siu\)/, "")
  return new RegExp(`^(?:${source})$`, "is").test(value)
}

describe("searchConditions", () => {
  it("is one contains-pattern per column for ordinary text", () => {
    expect(searchConditions("char")).toEqual({ name: ["%char%"], description: ["%char%"] })
    expect(searchConditions("a(b")).toEqual({ name: ["%a(b%"], description: ["%a(b%"] })
  })

  it("turns PostgREST's * into %", () => {
    expect(searchConditions("a*b")).toEqual({ name: ["%a%b%"], description: ["%a%b%"] })
    expect(searchConditions("a\\*b")).toEqual({ name: ["%a\\%b%"], description: ["%a\\%b%"] })
  })

  it("ends the value at ) and ignores the rest, as PostgREST does", () => {
    expect(searchConditions("a)b")).toEqual({ name: ["%a"], description: [] })
    expect(searchConditions(")")).toEqual({ name: ["%"], description: [] })
  })

  it("rejects a comma that does not start a supported condition", () => {
    expect(() => searchConditions("a,b")).toThrow(SearchTermRejectedError)
    expect(() => searchConditions("x,current_value.gt.5")).toThrow(SearchTermRejectedError)
  })

  it("follows a comma into further name/description conditions", () => {
    expect(searchConditions("x,name.ilike.y")).toEqual({
      name: ["%x", "y%", "y%"],
      description: ["%x"],
    })
  })
})

describe("ilikeToRegex", () => {
  it("translates wildcards and escapes", () => {
    expect(ilikeToRegex("%abc%")).toBe("(?siu).*abc.*")
    expect(ilikeToRegex("%a_c%")).toBe("(?siu).*a.c.*")
    expect(ilikeToRegex("%a\\_c%")).toBe("(?siu).*a\\_c.*")
    // `*` is literal here: PostgREST's `*` -> `%` happens in searchConditions.
    expect(ilikeToRegex("%(.*)%")).toBe("(?siu).*\\(\\.\\*\\).*")
    expect(ilikeToRegex("%a\\\\b%")).toBe("(?siu).*a\\\\b.*")
  })

  it("matches like ILIKE", () => {
    expect(matches("%50\\%%", "Fifty 50% off")).toBe(true)
    expect(matches("%50\\%%", "500 off")).toBe(false)
    expect(matches("%a_c%", "xABCx")).toBe(true)
    expect(matches("%a\\_c%", "xABCx")).toBe(false)
    expect(matches("%a\\_c%", "xA_Cx")).toBe(true)
    // `%abc\%`: an escaped final %, so the value must END with "abc%".
    expect(matches("%abc\\%", "xabc%")).toBe(true)
    expect(matches("%abc\\%", "xabc%y")).toBe(false)
    expect(matches("%", "line one\nline two")).toBe(true)
  })

  it("a trailing lone escape matches nothing", () => {
    expect(ilikeToRegex("%a\\")).toBeNull()
    expect(matches("%a\\", "a\\")).toBe(false)
    expect(ilikeToRegex("%a\\\\")).toBe("(?siu).*a\\\\")
  })
})

describe("searchRegexes", () => {
  it("is null for a blank term", () => {
    expect(searchRegexes("")).toBeNull()
    expect(searchRegexes("   ")).toBeNull()
  })

  it("trims before building", () => {
    expect(searchRegexes("  ring ")).toEqual({ name: ["(?siu).*ring.*"], description: ["(?siu).*ring.*"] })
  })

  it("rejects what PostgREST would", () => {
    expect(() => searchRegexes("a,b")).toThrow(SearchTermRejectedError)
  })

  it("drops a condition that can never match", () => {
    expect(searchRegexes("a\\)")).toEqual({ name: [], description: [] })
  })
})
