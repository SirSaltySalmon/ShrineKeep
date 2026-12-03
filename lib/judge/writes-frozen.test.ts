import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

/**
 * The cutover freeze (`WRITES_FROZEN=true`, docs/neo4j-cutover.md) only holds
 * if every route that can change domain data checks it. A write made during
 * the window lands in Postgres after the import and is lost at the switch.
 *
 * So every API route that exports a non-GET handler must either be guarded or
 * be listed below with the reason it needs no guard. A new write route that
 * does neither fails here.
 */

/** A route is guarded when its source goes through one of these. */
const GUARDS = [
  "requireMutableUser", // session routes
  "withMutableUser", // lib/http/route.ts: requireMutableUser in a wrapper
  "withMutableModerator", // lib/http/route.ts: requireModerator, then the freeze
  "writesFrozen", // routes that authenticate another way
  "handleSocialMutation", // lib/social/server/http.ts checks the freeze
  "handleSocialMarkRead",
]

/** Non-GET routes that write no domain data, and why. */
const EXEMPT: Record<string, string> = {
  "app/api/agent/collection-context/route.ts": "read (POST carries the query)",
  "app/api/agent/wishlist-context/route.ts": "read (POST carries the query)",
  "app/api/boxes/sparklines/route.ts": "read (POST carries the box ids)",
  "app/api/boxes/subtree/count/route.ts": "read (POST carries the box ids)",
  "app/api/boxes/subtree/route.ts": "read (POST carries the box ids)",
  "app/api/auth/password/change/route.ts": "Supabase Auth only",
  "app/api/auth/password/forgot/route.ts": "Supabase Auth only",
  "app/api/auth/signup/validate/route.ts": "validation, writes nothing",
  "app/api/media/gc/route.ts": "cron worker; does nothing in neo4j mode until the graph owns storage",
  "app/api/moderation/cancel-subscription/route.ts": "billing, which stays in Supabase",
  "app/api/moderation/lookup-user/route.ts": "read (POST carries the query)",
  "app/api/stripe/checkout/route.ts": "billing, which stays in Supabase",
  "app/api/stripe/portal/route.ts": "billing, which stays in Supabase",
  "app/api/stripe/subscription/end-now/route.ts": "billing, which stays in Supabase",
  "app/api/stripe/webhook/route.ts": "billing, which stays in Supabase",
}

function routeFiles(dir: string, found: string[] = []): string[] {
  readdirSync(dir).forEach((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) routeFiles(path, found)
    else if (name === "route.ts") found.push(path)
  })
  return found
}

const WRITE_HANDLER = /export\s+(?:async\s+)?(?:function|const)\s+(?:POST|PUT|PATCH|DELETE)\b/

describe("the cutover write freeze covers every write route", () => {
  const root = process.cwd()
  const writers = routeFiles(join(root, "app", "api"))
    .map((path) => ({ path: relative(root, path).split("\\").join("/"), source: readFileSync(path, "utf8") }))
    .filter((file) => WRITE_HANDLER.test(file.source))

  it("finds the write routes", () => {
    expect(writers.length).toBeGreaterThan(20)
  })

  it("has no write route that is neither guarded nor exempt", () => {
    const unguarded = writers
      .filter((file) => !GUARDS.some((guard) => file.source.indexOf(guard) >= 0))
      .map((file) => file.path)
      .filter((path) => !(path in EXEMPT))
    expect(unguarded).toEqual([])
  })

  it("lists no exemption for a route that is gone or is guarded after all", () => {
    const stale = Object.keys(EXEMPT).filter((path) => {
      const file = writers.filter((candidate) => candidate.path === path)[0]
      return !file || GUARDS.some((guard) => file.source.indexOf(guard) >= 0)
    })
    expect(stale).toEqual([])
  })
})
