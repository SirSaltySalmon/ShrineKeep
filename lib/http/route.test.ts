import { NextRequest, NextResponse } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { parseBody } from "@/lib/http/body"
import { HttpError } from "@/lib/http/errors"
import { WRITES_FROZEN_MESSAGE } from "@/lib/judge/require-mutable-user"
import { cronRequest, jsonRequest, routeMocks, signIn, TEST_USER_ID } from "@/lib/testing/route-mocks"
import { withCron, withModerator, withMutableModerator, withMutableUser, withSessionUser } from "./route"

vi.mock("@/lib/supabase/server", async () => (await import("@/lib/testing/route-mocks")).supabaseServerModule())
vi.mock("@/lib/monitoring/sentry", async () => (await import("@/lib/testing/route-mocks")).sentryModule())

const ENDPOINT = "http://localhost/api/test"
const options = { area: "test", route: "/api/test", fallback: "Failed to test" }

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("withMutableUser", () => {
  const handler = vi.fn(async ({ user }: { user: { id: string } }) => NextResponse.json({ userId: user.id }))
  const POST = withMutableUser(handler, options)

  it("runs the handler with the session user", async () => {
    const client = signIn(TEST_USER_ID)
    const response = await POST(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ userId: TEST_USER_ID })
    expect(handler.mock.calls[0][0]).toMatchObject({ supabase: client })
    // Writes ask the Auth server, not the local JWT check.
    expect(client.auth.getUser).toHaveBeenCalled()
  })

  it("answers 401 Unauthorized without a session", async () => {
    signIn(null)
    const response = await POST(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(handler).not.toHaveBeenCalled()
  })

  it("answers 503 writes_frozen during the freeze, before reading the session", async () => {
    vi.stubEnv("WRITES_FROZEN", "true")
    const response = await POST(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(503)
    expect(response.headers.get("Retry-After")).toBe("300")
    await expect(response.json()).resolves.toEqual({ error: WRITES_FROZEN_MESSAGE, code: "writes_frozen" })
    expect(routeMocks.createSupabaseServerClient).not.toHaveBeenCalled()
  })

  it("answers an HttpError as itself, without reporting it", async () => {
    signIn(TEST_USER_ID)
    const route = withMutableUser(async () => {
      throw new HttpError(409, "Taken", { code: "conflict", headers: { "X-Test": "1" } })
    }, options)
    const response = await route(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(409)
    expect(response.headers.get("X-Test")).toBe("1")
    await expect(response.json()).resolves.toEqual({ error: "Taken", code: "conflict" })
    expect(routeMocks.captureRouteException).not.toHaveBeenCalled()
  })

  it("answers a parseBody failure 400 with the schema's message", async () => {
    signIn(TEST_USER_ID)
    const schema = z.object({ name: z.string({ error: "name is required" }) })
    const route = withMutableUser(async ({ request }) => NextResponse.json(await parseBody(request, schema)), options)
    const response = await route(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "name is required" })
  })

  it("uses mapError for errors the route expects", async () => {
    signIn(TEST_USER_ID)
    const route = withMutableUser(
      async () => {
        throw new Error("domain says no")
      },
      { ...options, mapError: (error) => (error instanceof Error ? new HttpError(422, "No") : undefined) }
    )
    const response = await route(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: "No" })
  })

  it("answers an unexpected error with the fallback and reports it with the user", async () => {
    signIn(TEST_USER_ID)
    const failure = new Error('relation "items" does not exist')
    const route = withMutableUser(
      async () => {
        throw failure
      },
      { ...options, mapError: () => undefined }
    )
    const response = await route(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to test" })
    expect(routeMocks.captureRouteException).toHaveBeenCalledWith(failure, {
      area: "test",
      route: "/api/test",
      userId: TEST_USER_ID,
    })
  })

  it("answers the fallback when the session lookup itself throws", async () => {
    routeMocks.createSupabaseServerClient.mockRejectedValue(new Error("cookies() outside a request"))
    const response = await POST(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to test" })
    expect(routeMocks.captureRouteException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ userId: null })
    )
  })

  it("passes the route params through", async () => {
    signIn(TEST_USER_ID)
    const route = withMutableUser<{ boxId: string }>(async ({ params }) => NextResponse.json(await params), options)
    const response = await route(jsonRequest(ENDPOINT, {}), { params: Promise.resolve({ boxId: "b1" }) })
    await expect(response.json()).resolves.toEqual({ boxId: "b1" })
  })

  it("answers the fallback when a handler reads params it was not given", async () => {
    signIn(TEST_USER_ID)
    const route = withMutableUser(async ({ params }) => NextResponse.json(await params), options)
    const response = await route(jsonRequest(ENDPOINT, {}))
    expect(response.status).toBe(500)
  })
})

describe("withSessionUser", () => {
  const GET = withSessionUser(async ({ user }) => NextResponse.json(user), options)

  it("runs the handler with the locally verified user", async () => {
    const client = signIn({ id: TEST_USER_ID, email: "a@example.com" })
    const response = await GET(new NextRequest(ENDPOINT))
    await expect(response.json()).resolves.toEqual({ id: TEST_USER_ID, email: "a@example.com" })
    expect(client.auth.getClaims).toHaveBeenCalled()
    expect(client.auth.getUser).not.toHaveBeenCalled()
  })

  it("answers 401 Unauthorized without a session", async () => {
    signIn(null)
    const response = await GET(new NextRequest(ENDPOINT))
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" })
  })

  it("asks the Auth server when verify is auth-server", async () => {
    const client = signIn({ id: TEST_USER_ID })
    const route = withSessionUser(async ({ user }) => NextResponse.json(user), { ...options, verify: "auth-server" })
    const response = await route(new NextRequest(ENDPOINT))
    await expect(response.json()).resolves.toEqual({ id: TEST_USER_ID, email: null })
    expect(client.auth.getUser).toHaveBeenCalled()
    expect(client.auth.getClaims).not.toHaveBeenCalled()
  })

  it("does not apply the write freeze", async () => {
    vi.stubEnv("WRITES_FROZEN", "true")
    signIn(TEST_USER_ID)
    const response = await GET(new NextRequest(ENDPOINT))
    expect(response.status).toBe(200)
  })
})

describe("withModerator / withMutableModerator", () => {
  const handler = vi.fn(async ({ moderator }: { moderator: { id: string; email: string } }) =>
    NextResponse.json(moderator)
  )
  const lookup = withModerator(handler, options)
  const purge = withMutableModerator(handler, options)
  const fromOrigin = (origin: string) => jsonRequest(ENDPOINT, {}, { headers: { origin } })

  beforeEach(() => {
    vi.stubEnv("MODERATOR_EMAILS", "mod@example.com")
    vi.stubEnv("MODERATION_CORS_ORIGINS", "http://tools.local")
  })

  it("runs the handler for a moderator, with CORS for an allowed origin", async () => {
    signIn({ id: TEST_USER_ID, email: "MOD@example.com" })
    const response = await lookup(fromOrigin("http://tools.local"))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ id: TEST_USER_ID, email: "MOD@example.com" })
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://tools.local")
  })

  it("answers 401 without a session and 403 for a non-moderator, with CORS", async () => {
    signIn(null)
    const anonymous = await lookup(fromOrigin("http://tools.local"))
    expect(anonymous.status).toBe(401)
    await expect(anonymous.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(anonymous.headers.get("Access-Control-Allow-Origin")).toBe("http://tools.local")

    signIn({ id: TEST_USER_ID, email: "user@example.com" })
    const forbidden = await lookup(fromOrigin("http://tools.local"))
    expect(forbidden.status).toBe(403)
    await expect(forbidden.json()).resolves.toEqual({ error: "Unauthorized" })
    expect(handler).not.toHaveBeenCalled()
  })

  it("answers 503 when no moderators are configured", async () => {
    vi.stubEnv("MODERATOR_EMAILS", "")
    const response = await lookup(fromOrigin("http://tools.local"))
    expect(response.status).toBe(503)
  })

  it("adds no CORS headers for an origin that is not allowed", async () => {
    signIn({ id: TEST_USER_ID, email: "mod@example.com" })
    const response = await lookup(fromOrigin("http://evil.local"))
    expect(response.status).toBe(200)
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull()
  })

  it("puts CORS on the fallback answer too", async () => {
    signIn({ id: TEST_USER_ID, email: "mod@example.com" })
    const route = withModerator(async () => {
      throw new Error("boom")
    }, options)
    const response = await route(fromOrigin("http://tools.local"))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to test" })
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://tools.local")
  })

  it("only the mutable variant applies the write freeze, after the moderator check", async () => {
    vi.stubEnv("WRITES_FROZEN", "true")
    signIn({ id: TEST_USER_ID, email: "mod@example.com" })
    expect((await lookup(fromOrigin("http://tools.local"))).status).toBe(200)
    const frozen = await purge(fromOrigin("http://tools.local"))
    expect(frozen.status).toBe(503)
    await expect(frozen.json()).resolves.toMatchObject({ code: "writes_frozen" })

    signIn(null)
    expect((await purge(fromOrigin("http://tools.local"))).status).toBe(401)
  })
})

describe("withCron", () => {
  const handler = vi.fn(async () => NextResponse.json({ ok: true }))
  const GET = withCron(handler, options)

  it("runs the handler with the right bearer secret", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret")
    const response = await GET(cronRequest(ENDPOINT, "s3cret"))
    await expect(response.json()).resolves.toEqual({ ok: true })
  })

  it.each([
    ["a wrong secret", "nope"],
    ["no header", undefined],
  ])("answers a plain-text 401 for %s", async (_label, secret) => {
    vi.stubEnv("CRON_SECRET", "s3cret")
    const response = await GET(cronRequest(ENDPOINT, secret))
    expect(response.status).toBe(401)
    await expect(response.text()).resolves.toBe("Unauthorized")
    expect(handler).not.toHaveBeenCalled()
  })

  it("rejects every request when no secret is configured", async () => {
    vi.stubEnv("CRON_SECRET", "")
    const response = await GET(cronRequest(ENDPOINT, ""))
    expect(response.status).toBe(401)
    expect(handler).not.toHaveBeenCalled()
  })

  it("takes a custom secret and unauthorized answer", async () => {
    const route = withCron(handler, {
      ...options,
      secret: () => "worker",
      unauthorized: () => new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } }),
    })
    expect((await route(cronRequest(ENDPOINT, "worker"))).status).toBe(200)
    const rejected = await route(cronRequest(ENDPOINT, "s3cret"))
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("Cache-Control")).toBe("no-store")
  })

  it("answers an unexpected error with the fallback", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret")
    const route = withCron(async () => {
      throw new Error("queue down")
    }, options)
    const response = await route(cronRequest(ENDPOINT, "s3cret"))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: "Failed to test" })
    expect(routeMocks.captureRouteException).toHaveBeenCalledTimes(1)
  })
})

describe("withModerator with immutable response headers", () => {
  it("copies the response so CORS can still be added", async () => {
    vi.stubEnv("MODERATOR_EMAILS", "mod@example.com")
    vi.stubEnv("MODERATION_CORS_ORIGINS", "http://tools.local")
    signIn({ id: TEST_USER_ID, email: "mod@example.com" })
    const route = withModerator(async () => Response.redirect("http://localhost/elsewhere", 307), options)
    const response = await route(jsonRequest(ENDPOINT, {}, { headers: { origin: "http://tools.local" } }))
    expect(response.status).toBe(307)
    expect(response.headers.get("Location")).toBe("http://localhost/elsewhere")
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://tools.local")
  })
})
