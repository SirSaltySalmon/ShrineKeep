import { createHmac } from "node:crypto"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { LOCAL_STACK } from "./env"

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url")
}

/** A JWT the local PostgREST accepts. Signed with the local stack's throwaway secret. */
export function signLocalJwt(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const payload = base64url(JSON.stringify({ ...claims, iat: now, exp: now + 24 * 60 * 60 }))
  const signature = createHmac("sha256", LOCAL_STACK.jwtSecret).update(`${header}.${payload}`).digest("base64url")
  return `${header}.${payload}.${signature}`
}

/**
 * supabase-js talks to `<url>/rest/v1/...`; a bare PostgREST serves at `/`.
 * Storage has no local stand-in: those calls succeed with an empty result.
 */
const localFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  if (url.includes("/storage/v1/")) {
    return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }))
  }
  return fetch(url.replace("/rest/v1", ""), init)
}

/**
 * A real supabase-js client against the local Postgres through PostgREST, with
 * the same roles, RLS policies, triggers and functions as the hosted project.
 * Existing `lib/api` and `lib/services` code runs against it unchanged.
 *
 * - `authenticated` + `userId`: what a signed-in browser or route handler gets.
 * - `service_role`: what `createSupabaseServiceClient()` gets (bypasses RLS).
 */
export function createLocalSupabase(role: "authenticated" | "service_role" | "anon", userId?: string): SupabaseClient {
  if (role === "authenticated" && !userId) throw new Error("createLocalSupabase: authenticated needs a userId")
  const token = signLocalJwt(role === "authenticated" ? { role, sub: userId } : { role })
  return createClient(LOCAL_STACK.postgrestUrl, token, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: localFetch },
  })
}
