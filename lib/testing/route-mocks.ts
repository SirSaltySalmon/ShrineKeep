import { NextRequest } from "next/server"
import { vi } from "vitest"

/**
 * Shared mocks for route tests. Test code only.
 *
 * `vi.mock` is hoisted above imports, so a test wires the mocked modules with
 * a factory that imports this file:
 *
 *   vi.mock("@/lib/supabase/server", async () => (await import("@/lib/testing/route-mocks")).supabaseServerModule())
 *   vi.mock("@/lib/monitoring/sentry", async () => (await import("@/lib/testing/route-mocks")).sentryModule())
 *   import { routeMocks, signIn, jsonRequest } from "@/lib/testing/route-mocks"
 *
 * Vitest gives each test file its own module registry, so `routeMocks` is one
 * set of spies per file, shared by the factories and the test.
 */

/** A user as `auth.getUser()` returns it; only the fields routes read. */
export interface FakeUser {
  id: string
  email?: string | null
}

/** A stand-in for the cookie-bound or service Supabase client. Add `from`/`rpc` when the route queries. */
export interface FakeSupabase {
  auth: {
    getUser: ReturnType<typeof vi.fn>
    getClaims: ReturnType<typeof vi.fn>
  }
  from: ReturnType<typeof vi.fn>
  rpc: ReturnType<typeof vi.fn>
}

export const TEST_USER_ID = "00000000-0000-4000-8000-000000000001"

export const routeMocks = {
  createSupabaseServerClient: vi.fn<() => Promise<FakeSupabase>>(),
  createSupabaseServiceClient: vi.fn<() => unknown>(),
  captureRouteException: vi.fn(),
  captureRouteMessage: vi.fn(),
}

/**
 * A fake client for `user` (null: signed out). `getUser` and `getClaims` agree,
 * so both `requireMutableUser` and `readSessionUser` see the same session.
 * `from` and `rpc` throw unless the test replaces them: a route that queries
 * what the test did not expect fails loudly. (The sandbox check that every
 * mutable route makes treats a throwing `from` as "not a sandbox".)
 */
export function fakeSupabase(user: FakeUser | null, overrides: Partial<Pick<FakeSupabase, "from" | "rpc">> = {}) {
  const claims = user ? { claims: { sub: user.id, email: user.email ?? undefined } } : null
  const client: FakeSupabase = {
    auth: {
      getUser: vi.fn(async () => ({ data: { user }, error: null })),
      getClaims: vi.fn(async () => ({ data: claims, error: null })),
    },
    from:
      overrides.from ??
      vi.fn((table: string) => {
        throw new Error(`unexpected query on ${table}`)
      }),
    rpc:
      overrides.rpc ??
      vi.fn((name: string) => {
        throw new Error(`unexpected rpc ${name}`)
      }),
  }
  return client
}

/** Makes `createSupabaseServerClient()` resolve to a fake client for `user`, and returns that client. */
export function signIn(user: FakeUser | string | null, overrides: Partial<Pick<FakeSupabase, "from" | "rpc">> = {}) {
  const client = fakeSupabase(typeof user === "string" ? { id: user } : user, overrides)
  routeMocks.createSupabaseServerClient.mockResolvedValue(client)
  return client
}

/** Factory result for `vi.mock("@/lib/supabase/server", ...)`. */
export function supabaseServerModule() {
  return { createSupabaseServerClient: routeMocks.createSupabaseServerClient }
}

/** Factory result for `vi.mock("@/lib/supabase/service", ...)`. */
export function supabaseServiceModule() {
  return { createSupabaseServiceClient: routeMocks.createSupabaseServiceClient }
}

/** Factory result for `vi.mock("@/lib/monitoring/sentry", ...)`: spans run their callback, captures are spies. */
export function sentryModule() {
  return {
    startRouteSpan: async <T>(_name: string, _op: string, _attributes: unknown, callback: () => Promise<T>) =>
      callback(),
    captureRouteException: routeMocks.captureRouteException,
    captureRouteMessage: routeMocks.captureRouteMessage,
  }
}

/** A JSON request. `body` is serialised unless it is already a string (to send malformed JSON). */
export function jsonRequest(
  url: string,
  body: unknown,
  init: { method?: string; headers?: Record<string, string> } = {}
) {
  return new NextRequest(url, {
    method: init.method ?? "POST",
    headers: { "Content-Type": "application/json", ...init.headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

/** A cron request; `secret` undefined sends no `Authorization` header. */
export function cronRequest(url: string, secret?: string, init: { method?: string } = {}) {
  return new NextRequest(url, {
    method: init.method ?? "GET",
    headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` },
  })
}
