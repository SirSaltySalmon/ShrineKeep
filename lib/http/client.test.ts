import { afterEach, describe, expect, it, vi } from "vitest"
import { ApiError, NETWORK_ERROR_MESSAGE, errorMessage, isItemCapError, itemCapDetails, requestJson } from "./client"

function respond(body: unknown, status = 200) {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(text, { status }))
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected the promise to reject")
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("requestJson", () => {
  it("returns the parsed JSON body of a 2xx answer", async () => {
    vi.stubGlobal("fetch", respond({ id: "a", name: "Shelf" }))
    await expect(requestJson<{ id: string; name: string }>("/api/boxes/a")).resolves.toEqual({
      id: "a",
      name: "Shelf",
    })
  })

  it("sends `json` as a JSON body with the content type", async () => {
    const fetchMock = respond({ ok: true })
    vi.stubGlobal("fetch", fetchMock)
    await requestJson("/api/tags", { method: "POST", json: { name: "Red" } })
    const init = fetchMock.mock.calls[0][1]
    expect(init?.method).toBe("POST")
    expect(init?.body).toBe(JSON.stringify({ name: "Red" }))
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json")
  })

  it("keeps a content type the caller set and passes other init through", async () => {
    const fetchMock = respond({})
    vi.stubGlobal("fetch", fetchMock)
    await requestJson("/api/x", {
      json: { a: 1 },
      headers: { "Content-Type": "application/merge-patch+json" },
      cache: "no-store",
    })
    const init = fetchMock.mock.calls[0][1]
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/merge-patch+json")
    expect(init?.cache).toBe("no-store")
    expect(init).not.toHaveProperty("parse")
    expect(init).not.toHaveProperty("fallbackMessage")
  })

  it("resolves null for an empty 2xx body", async () => {
    vi.stubGlobal("fetch", respond(""))
    await expect(requestJson("/api/x", { method: "DELETE" })).resolves.toBeNull()
  })

  it("runs `parse` on the body and returns its result", async () => {
    vi.stubGlobal("fetch", respond({ count: "3" }))
    const parse = (data: unknown) => Number((data as { count: string }).count)
    await expect(requestJson("/api/x", { parse })).resolves.toBe(3)
  })

  it("throws an ApiError with the route's `error` and `code`", async () => {
    vi.stubGlobal("fetch", respond({ error: "Box not found", code: "not_found" }, 404))
    const error = await caught(requestJson("/api/boxes/a"))
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ message: "Box not found", status: 404, code: "not_found" })
    expect((error as ApiError).body).toEqual({ error: "Box not found", code: "not_found" })
  })

  it("falls back to a status message, or the caller's, when the error body has no `error`", async () => {
    vi.stubGlobal("fetch", respond("<html>Bad gateway</html>", 502))
    await expect(requestJson("/api/x")).rejects.toMatchObject({ message: "Request failed (502)", status: 502 })
    await expect(requestJson("/api/x", { fallbackMessage: "Failed to paste" })).rejects.toMatchObject({
      message: "Failed to paste",
    })
  })

  it("throws when a 2xx body is not JSON", async () => {
    vi.stubGlobal("fetch", respond("<html>login</html>"))
    await expect(requestJson("/api/x")).rejects.toMatchObject({ status: 200 })
  })

  it("turns a network failure into a status-0 ApiError with a readable message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch")
      })
    )
    const error = await caught(requestJson("/api/x"))
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 0, message: NETWORK_ERROR_MESSAGE })
  })

  it("rethrows an abort untouched", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw abort
      })
    )
    await expect(requestJson("/api/x")).rejects.toBe(abort)
  })

  it("rethrows the caller's abort reason and a timeout untouched", async () => {
    const controller = new AbortController()
    const reason = new Error("navigated away")
    controller.abort(reason)
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        throw init?.signal?.reason
      })
    )
    await expect(requestJson("/api/x", { signal: controller.signal })).rejects.toBe(reason)

    const timeout = new DOMException("The operation timed out.", "TimeoutError")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw timeout
      })
    )
    await expect(requestJson("/api/x")).rejects.toBe(timeout)
  })

  it("does not read a body that failed mid-stream as an empty success", async () => {
    const dropped = new TypeError("network connection was lost")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ start: (controller) => controller.error(dropped) })))
    )
    const error = await caught(requestJson("/api/x"))
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 0, message: NETWORK_ERROR_MESSAGE, cause: dropped })
  })

  it("rethrows an abort that lands while the body is read", async () => {
    const controller = new AbortController()
    const abort = new DOMException("The operation was aborted.", "AbortError")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort(abort)
        return new Response(new ReadableStream({ start: (stream) => stream.error(abort) }))
      })
    )
    await expect(requestJson("/api/x", { signal: controller.signal })).rejects.toBe(abort)
  })

  it("throws an ApiError, not the parser's error, when `parse` rejects the body", async () => {
    vi.stubGlobal("fetch", respond({ id: 7 }))
    const schemaError = new Error('[{"code":"invalid_type","path":["id"]}]')
    const error = await caught(
      requestJson("/api/x", {
        parse: () => {
          throw schemaError
        },
      })
    )
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 200, body: { id: 7 }, cause: schemaError })
    expect((error as ApiError).message).toMatch(/unexpected response/i)
  })
})

describe("item cap errors", () => {
  // The body `itemCapResponse` in lib/api/item-cap-error.ts answers with.
  const capBody = { error: "item_limit_reached", currentCount: 100, cap: 100 }

  it("recognises the server's item-cap 403 and reads its numbers", async () => {
    vi.stubGlobal("fetch", respond(capBody, 403))
    const error = await caught(requestJson("/api/items", { method: "POST", json: {} }))
    expect(isItemCapError(error)).toBe(true)
    expect(itemCapDetails(error)).toEqual({ currentCount: 100, cap: 100 })
    expect((error as ApiError).message).not.toBe("item_limit_reached")
  })

  it("does not treat other errors as the cap", async () => {
    vi.stubGlobal("fetch", respond({ error: "Forbidden" }, 403))
    const forbidden = await caught(requestJson("/api/x"))
    expect(isItemCapError(forbidden)).toBe(false)
    expect(itemCapDetails(forbidden)).toBeNull()

    vi.stubGlobal("fetch", respond(capBody, 400))
    expect(isItemCapError(await caught(requestJson("/api/x")))).toBe(false)

    expect(isItemCapError(new Error("item_limit_reached"))).toBe(false)
    expect(isItemCapError(null)).toBe(false)
  })

  it("has no details when the cap body leaves out the numbers", () => {
    const error = new ApiError("limit", { status: 403, code: "item_limit_reached", body: { error: "x" } })
    expect(isItemCapError(error)).toBe(true)
    expect(itemCapDetails(error)).toBeNull()
  })
})

describe("errorMessage", () => {
  it("uses the error's message, a string, or the fallback", () => {
    expect(errorMessage(new Error("Nope"))).toBe("Nope")
    expect(errorMessage("Plain")).toBe("Plain")
    expect(errorMessage(new Error(""), "Fallback")).toBe("Fallback")
    expect(errorMessage({ weird: true }, "Fallback")).toBe("Fallback")
    expect(errorMessage(undefined)).toMatch(/something went wrong/i)
  })
})
