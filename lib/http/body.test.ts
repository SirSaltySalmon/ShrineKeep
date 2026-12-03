import { describe, expect, it } from "vitest"
import { z } from "zod"
import { BODY_TOO_LARGE_MESSAGE, hasJsonContentType, INVALID_JSON_MESSAGE, parseBody, readJsonWithLimit } from "./body"
import { HttpError } from "./errors"

function post(body: BodyInit | null, headers: Record<string, string> = { "content-type": "application/json" }) {
  return new Request("http://localhost/api/test", { method: "POST", headers, body })
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause
  )
  if (!(error instanceof HttpError)) throw new Error(`expected an HttpError, got ${String(error)}`)
  return error
}

const schema = z.object({
  name: z.string({ error: "name is required" }),
  count: z.number().int().optional(),
})

describe("parseBody", () => {
  it("returns the parsed body", async () => {
    await expect(parseBody(post(JSON.stringify({ name: "a", count: 2 })), schema)).resolves.toEqual({
      name: "a",
      count: 2,
    })
  })

  it("drops keys the schema does not name", async () => {
    await expect(parseBody(post(JSON.stringify({ name: "a", userId: "x" })), schema)).resolves.toEqual({ name: "a" })
  })

  it("throws 400 with the first issue's message for a mismatch", async () => {
    const error = await rejection(parseBody(post(JSON.stringify({ count: 2 })), schema))
    expect(error.status).toBe(400)
    expect(error.message).toBe("name is required")
  })

  it("uses invalidMessage and code when given", async () => {
    const error = await rejection(
      parseBody(post(JSON.stringify({})), schema, { invalidMessage: "Invalid request", code: "invalid_input" })
    )
    expect(error).toMatchObject({ status: 400, message: "Invalid request", code: "invalid_input" })
  })

  it.each([["not json"], [""], [null]])("throws 400 Invalid JSON body for %j", async (body) => {
    const error = await rejection(parseBody(post(body), schema))
    expect(error).toMatchObject({ status: 400, message: INVALID_JSON_MESSAGE })
  })

  it("throws 400 for a JSON value that is not an object", async () => {
    const error = await rejection(parseBody(post("null"), schema))
    expect(error.status).toBe(400)
  })

  it("enforces maxBytes", async () => {
    const big = JSON.stringify({ name: "x".repeat(100) })
    await expect(parseBody(post(big), schema, { maxBytes: 1000 })).resolves.toEqual({ name: "x".repeat(100) })
    const error = await rejection(parseBody(post(big), schema, { maxBytes: 50 }))
    expect(error).toMatchObject({ status: 400, message: BODY_TOO_LARGE_MESSAGE })
  })

  it("maps malformed JSON under maxBytes to Invalid JSON body", async () => {
    const error = await rejection(parseBody(post("{"), schema, { maxBytes: 50 }))
    expect(error.message).toBe(INVALID_JSON_MESSAGE)
  })
})

describe("readJsonWithLimit", () => {
  it("parses a body within the limit", async () => {
    await expect(readJsonWithLimit(post('{"a":1}'), 7)).resolves.toEqual({ ok: true, value: { a: 1 } })
  })

  it("stops past the limit", async () => {
    await expect(readJsonWithLimit(post('{"a":1}'), 6)).resolves.toEqual({ ok: false, reason: "too_large" })
  })

  it("counts bytes, not characters", async () => {
    await expect(readJsonWithLimit(post('"éé"'), 5)).resolves.toEqual({ ok: false, reason: "too_large" })
    await expect(readJsonWithLimit(post('"éé"'), 6)).resolves.toEqual({ ok: true, value: "éé" })
  })

  it("stops reading a streamed body as soon as it passes the limit", async () => {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(10).fill(32))
      },
    })
    const request = new Request("http://localhost/api/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit)
    await expect(readJsonWithLimit(request, 25)).resolves.toEqual({ ok: false, reason: "too_large" })
    expect(pulled).toBeLessThan(10)
  })

  it("reports no body and invalid JSON", async () => {
    await expect(readJsonWithLimit(post(null), 10)).resolves.toEqual({ ok: false, reason: "no_body" })
    await expect(readJsonWithLimit(post("{"), 10)).resolves.toEqual({ ok: false, reason: "invalid_json" })
  })
})

describe("hasJsonContentType", () => {
  it.each([
    ["application/json", true],
    ["application/json; charset=utf-8", true],
    ["Application/JSON", true],
    ["text/plain", false],
    ["application/jsonp", false],
  ])("%s -> %s", (type, expected) => {
    expect(hasJsonContentType(post("{}", { "content-type": type }))).toBe(expected)
  })

  it("is false without a content type", () => {
    expect(hasJsonContentType(new Request("http://localhost/api/test", { method: "POST" }))).toBe(false)
  })
})

describe("readJsonWithLimit on an aborted upload", () => {
  it("reports invalid_json instead of throwing", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":'))
        controller.error(new Error("client went away"))
      },
    })
    const request = new Request("http://localhost/api/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit)
    await expect(readJsonWithLimit(request, 100)).resolves.toEqual({ ok: false, reason: "invalid_json" })
  })
})
