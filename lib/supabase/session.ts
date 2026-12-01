import * as React from "react"
import { createSupabaseServerClient } from "./server"

/**
 * Session checks for read paths.
 *
 * `readSessionUser` verifies the session JWT with `auth.getClaims()`. When the
 * project signs tokens with an asymmetric key (ES256/RS256 with a `kid`), that
 * check runs locally against the project's JWKS, which auth-js caches for ten
 * minutes, so a read costs no round trip to Supabase Auth. With a symmetric
 * (HS256) key, `getClaims()` falls back to `getUser(token)` and costs the same
 * network call as before.
 *
 * The trade-off: a locally verified token stays valid until it expires (up to
 * an hour) even if, after it was issued, the user was deleted or banned or the
 * session was revoked (sign out everywhere, password change). In this app a ban
 * hard-deletes the user and their rows, so a banned user's token reads nothing;
 * a revoked session's token can still read its owner's data until it expires.
 * That is acceptable for reads ONLY.
 *
 * A layout and its page must use the same check: if the layout verifies locally
 * and the page asks the Auth server (or the reverse), they can disagree and
 * neither redirects. That is why `app/settings/layout.tsx` stays on `getUser()`,
 * matching `app/settings/page.tsx`, which needs the full user record.
 *
 * Rule: local verification is for reads. Anything that writes, charges, changes
 * credentials, moderates or mints accounts must call `supabase.auth.getUser()`
 * (directly or through `requireMutableUser`), which asks the Auth server.
 */

/** The identity a read path needs. Claims carry no `identities`; use `getUser()` for those. */
export interface SessionUser {
  id: string
  email: string | null
}

type ClaimsResult = {
  data: { claims: { sub?: unknown; email?: unknown } } | null
  error: unknown
}

type UserResult = {
  data: { user: { id: string; email?: string | null } | null }
  error: unknown
}

/** The slice of `SupabaseClient["auth"]` this module uses. `getClaims` is optional so plain `getUser` mocks still work. */
export interface SessionAuth {
  getClaims?: (jwt?: string) => Promise<ClaimsResult>
  getUser(jwt?: string): Promise<UserResult>
}

function fromClaims(result: ClaimsResult | null | undefined): SessionUser | null {
  if (!result || result.error || !result.data) return null
  const { sub, email } = result.data.claims ?? {}
  if (typeof sub !== "string" || sub === "") return null
  return { id: sub, email: typeof email === "string" ? email : null }
}

function fromUser(result: UserResult | null | undefined): SessionUser | null {
  if (!result || result.error) return null
  const user = result.data?.user
  if (!user || typeof user.id !== "string") return null
  return { id: user.id, email: typeof user.email === "string" ? user.email : null }
}

/**
 * Verifies the current cookie session for a read and returns its user, or null
 * when there is no session, the session is invalid, or verification fails.
 * Never throws: `getClaims()` can throw plain errors (unsupported alg, expired
 * explicit JWT), and an auth failure on a read is simply "not signed in".
 */
export async function readSessionUser(auth: SessionAuth): Promise<SessionUser | null> {
  try {
    if (typeof auth.getClaims === "function") return fromClaims(await auth.getClaims())
    return fromUser(await auth.getUser())
  } catch {
    return null
  }
}

/**
 * Verifies an explicit bearer JWT for a read, with the same rules and the same
 * never-throws contract as `readSessionUser`.
 */
export async function readTokenUser(auth: SessionAuth, token: string): Promise<SessionUser | null> {
  try {
    if (typeof auth.getClaims === "function") return fromClaims(await auth.getClaims(token))
    return fromUser(await auth.getUser(token))
  } catch {
    return null
  }
}

/**
 * React's per-render `cache`. React 18.3 types declare it only in canary and
 * vitest's React does not ship it, but Next's vendored React has it at runtime.
 * Without it, each call simply runs again.
 */
const dedupe: <T extends (...args: never[]) => unknown>(fn: T) => T =
  (React as unknown as { cache?: <T extends (...args: never[]) => unknown>(fn: T) => T }).cache ??
  (fn => fn)

/**
 * Server-component session for read-only pages. Deduplicated within one server
 * render pass, so a layout and its page share one client and one session check.
 * It does nothing in Route Handlers; those call `readSessionUser` directly.
 */
export const getRequestSession = dedupe(async () => {
  const supabase = await createSupabaseServerClient()
  return { supabase, user: await readSessionUser(supabase.auth) }
})
