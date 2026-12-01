/**
 * The search page sends the user's text to PostgREST unescaped, as
 * `or=(name.ilike.%T%,description.ilike.%T%)`. To return the same rows from
 * the graph we reproduce what PostgREST 13 and Postgres make of that string:
 *
 * - PostgREST splits the logic tree on `,` and ends a value at the first `,`
 *   or `)`; whatever follows the closing `)` is ignored. So `a)b` searches
 *   names ending in `a`, and `a,b` is a parse error (HTTP 400).
 * - In `like`/`ilike` values PostgREST turns every `*` into `%`.
 * - Postgres `ILIKE`: `%` any run, `_` any one character, a backslash makes
 *   the next character literal. The pattern must match the whole value. A
 *   pattern ending in a lone backslash (only reachable through the `)` cut,
 *   e.g. `ring\)`) never matches: Postgres returns false, or raises an error
 *   when the text matches up to the backslash, which the page also shows as
 *   no results. We treat it as matching nothing.
 *
 * Terms PostgREST rejects throw `SearchTermRejectedError`. A term that would
 * smuggle a different filter through the comma (`x,price.gt.5`) is rejected
 * too instead of being reproduced; only `name.ilike.` / `description.ilike.`
 * conditions are supported.
 */

export class SearchTermRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SearchTermRejectedError"
  }
}

export interface IlikeConditions {
  /** `ILIKE` patterns (already with `*` turned into `%`) tested against `name`, any of which may match. */
  name: string[]
  /** The same for `description`. */
  description: string[]
}

const FIELDS: { field: keyof IlikeConditions; prefix: string }[] = [
  { field: "name", prefix: "name.ilike." },
  { field: "description", prefix: "description.ilike." },
]

/** What PostgREST filters on for a (trimmed, non-empty) search term. */
export function searchConditions(term: string): IlikeConditions {
  const conditions: IlikeConditions = { name: [], description: [] }
  // The text inside `or=( ... )`, plus the closing parenthesis.
  const source = `name.ilike.%${term}%,description.ilike.%${term}%)`
  let pos = 0
  for (;;) {
    const match = FIELDS.filter((candidate) => source.startsWith(candidate.prefix, pos))[0]
    if (!match) throw new SearchTermRejectedError("failed to parse logic tree")
    pos += match.prefix.length
    let end = pos
    while (end < source.length && source.charAt(end) !== "," && source.charAt(end) !== ")") end++
    if (end >= source.length) throw new SearchTermRejectedError("failed to parse logic tree")
    conditions[match.field].push(source.slice(pos, end).replace(/\*/g, "%"))
    if (source.charAt(end) === ")") return conditions
    pos = end + 1
  }
}

/**
 * A Postgres `ILIKE` pattern as a Java regex for Neo4j's `=~` (which matches
 * the whole string, like `ILIKE`). Case-insensitive, `.` matches newlines.
 * Case folding is Java's per-character Unicode folding; Postgres lowercases
 * with the database collation. They agree on ASCII and ordinary accented
 * letters (tested); exotic folds (titlecase digraphs, Turkish i) may differ.
 * `null` for a pattern ending in a lone escape, which matches nothing.
 */
export function ilikeToRegex(pattern: string): string | null {
  let out = ""
  for (let index = 0; index < pattern.length; index++) {
    const ch = pattern.charAt(index)
    if (ch === "%") out += ".*"
    else if (ch === "_") out += "."
    else if (ch === "\\") {
      if (index + 1 >= pattern.length) return null
      index++
      out += escapeRegexChar(pattern.charAt(index))
    } else out += escapeRegexChar(ch)
  }
  return `(?siu)${out}`
}

/** Backslash every ASCII punctuation character; Java regex allows that for all of them and nothing else is special. */
function escapeRegexChar(ch: string): string {
  return /[!-/:-@[-`{-~]/.test(ch) ? `\\${ch}` : ch
}

/** Regexes for the graph query: `null` when the term is blank (no text filter). */
export function searchRegexes(term: string): { name: string[]; description: string[] } | null {
  const trimmed = (term || "").trim()
  if (!trimmed) return null
  const conditions = searchConditions(trimmed)
  const regexes = (patterns: string[]) =>
    patterns.map(ilikeToRegex).filter((regex): regex is string => regex !== null)
  return { name: regexes(conditions.name), description: regexes(conditions.description) }
}
