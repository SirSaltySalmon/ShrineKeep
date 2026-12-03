import { beforeEach, describe, expect, it, vi } from "vitest"
import { routeMocks } from "@/lib/testing/route-mocks"
import { errorResponse, HttpError, toErrorResponse } from "./errors"

vi.mock("@/lib/monitoring/sentry", async () => (await import("@/lib/testing/route-mocks")).sentryModule())

const context = { area: "items", route: "/api/items/move", fallback: "Failed to move item" }

beforeEach(() => {
  vi.clearAllMocks()
})

describe("errorResponse", () => {
  it("answers { error } with the status", async () => {
    const response = errorResponse(404, "Not found")
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: "Not found" })
  })

  it("adds code and headers when given", async () => {
    const response = errorResponse(429, "Slow down", { code: "rate_limited", headers: { "Retry-After": "5" } })
    expect(response.headers.get("Retry-After")).toBe("5")
    await expect(response.json()).resolves.toEqual({ error: "Slow down", code: "rate_limited" })
  })
})

describe("HttpError", () => {
  it("is an Error carrying status, code and headers", () => {
    const error = new HttpError(409, "Conflict", { code: "conflict" })
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ name: "HttpError", status: 409, message: "Conflict", code: "conflict" })
  })
})

describe("toErrorResponse", () => {
  it("answers an HttpError as itself and does not report it", async () => {
    const response = toErrorResponse(new HttpError(400, "Bad"), context)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Bad" })
    expect(routeMocks.captureRouteException).not.toHaveBeenCalled()
  })

  it("answers what mapError returns", async () => {
    const mapError = vi.fn((error: unknown) =>
      error instanceof Error && error.message === "Invalid item id" ? new HttpError(400, error.message) : undefined
    )
    const response = toErrorResponse(new Error("Invalid item id"), { ...context, mapError })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid item id" })
    expect(routeMocks.captureRouteException).not.toHaveBeenCalled()
  })

  it("does not consult mapError for an HttpError", () => {
    const mapError = vi.fn(() => undefined)
    toErrorResponse(new HttpError(400, "Bad"), { ...context, mapError })
    expect(mapError).not.toHaveBeenCalled()
  })

  it.each([new Error("connection refused at 10.0.0.3:7687"), "a string", null, { message: "object" }])(
    "answers anything else (%j) with the fallback, never its message, and reports it",
    async (error) => {
      const response = toErrorResponse(error, { ...context, userId: "user-1", mapError: () => undefined })
      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({ error: "Failed to move item" })
      expect(routeMocks.captureRouteException).toHaveBeenCalledWith(error, {
        area: "items",
        route: "/api/items/move",
        userId: "user-1",
      })
    }
  )
})
