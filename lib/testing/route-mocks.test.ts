import { describe, expect, it } from "vitest"
import { readSessionUser } from "@/lib/supabase/session"
import {
  cronRequest,
  fakeSupabase,
  jsonRequest,
  routeMocks,
  sentryModule,
  signIn,
  supabaseServerModule,
} from "./route-mocks"

describe("route mocks", () => {
  it("fakeSupabase answers getUser and getClaims for the same user", async () => {
    const client = fakeSupabase({ id: "u1", email: "a@example.com" })
    await expect(client.auth.getUser()).resolves.toEqual({
      data: { user: { id: "u1", email: "a@example.com" } },
      error: null,
    })
    await expect(readSessionUser(client.auth)).resolves.toEqual({ id: "u1", email: "a@example.com" })
  })

  it("fakeSupabase signed out has no user either way", async () => {
    const client = fakeSupabase(null)
    await expect(client.auth.getUser()).resolves.toEqual({ data: { user: null }, error: null })
    await expect(readSessionUser(client.auth)).resolves.toBeNull()
  })

  it("throws on queries the test did not set up, and uses the ones it did", () => {
    expect(() => fakeSupabase(null).from("items")).toThrow("unexpected query on items")
    expect(() => fakeSupabase(null).rpc("x")).toThrow("unexpected rpc x")
    const from = () => "rows"
    expect(fakeSupabase(null, { from: from as never }).from).toBe(from)
  })

  it("signIn makes the server module resolve to the fake client", async () => {
    const client = signIn("u2")
    await expect(supabaseServerModule().createSupabaseServerClient()).resolves.toBe(client)
    await expect(readSessionUser(client.auth)).resolves.toEqual({ id: "u2", email: null })
  })

  it("sentryModule runs span callbacks and records captures", async () => {
    const sentry = sentryModule()
    await expect(sentry.startRouteSpan("n", "op", {}, async () => 7)).resolves.toBe(7)
    sentry.captureRouteException(new Error("x"), {})
    expect(routeMocks.captureRouteException).toHaveBeenCalledTimes(1)
  })

  it("builds JSON and cron requests", async () => {
    const request = jsonRequest("http://localhost/api/x", { a: 1 })
    expect(request.method).toBe("POST")
    expect(request.headers.get("content-type")).toBe("application/json")
    await expect(request.json()).resolves.toEqual({ a: 1 })
    await expect(jsonRequest("http://localhost/api/x", "{").text()).resolves.toBe("{")

    expect(cronRequest("http://localhost/api/x", "s").headers.get("authorization")).toBe("Bearer s")
    expect(cronRequest("http://localhost/api/x").headers.get("authorization")).toBeNull()
  })
})
