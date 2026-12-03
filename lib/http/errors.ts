import { NextResponse } from "next/server"
import { captureRouteException } from "@/lib/monitoring/sentry"

/** The body every error response has. */
export interface ErrorBody {
  error: string
  code?: string
}

/** The message every session route answers 401 with. */
export const UNAUTHORIZED_MESSAGE = "Unauthorized"

/**
 * An error that already knows its HTTP answer. Throw it from a route handler
 * (or a helper it calls) and the route wrapper turns it into
 * `{ error: message, code? }` with `status`. Never reported to Sentry.
 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string | undefined
  readonly headers: Record<string, string> | undefined

  constructor(status: number, message: string, options: { code?: string; headers?: Record<string, string> } = {}) {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.code = options.code
    this.headers = options.headers
  }
}

/** `{ error, code? }` with the given status. */
export function errorResponse(
  status: number,
  message: string,
  options: { code?: string; headers?: Record<string, string> } = {}
): NextResponse<ErrorBody> {
  const body: ErrorBody = options.code === undefined ? { error: message } : { error: message, code: options.code }
  return NextResponse.json(body, { status, headers: options.headers })
}

/** Turns an error the route did not expect into an `HttpError`, or returns undefined to leave it unexpected. */
export type ErrorMapper = (error: unknown) => HttpError | undefined

export interface ErrorContext {
  /** Sentry `area` tag, e.g. `items`. */
  area: string
  /** Sentry `route` tag, e.g. `/api/items/move`. */
  route: string
  /** The fixed message an unexpected error is answered with, e.g. `Failed to move item`. */
  fallback: string
  userId?: string | null
  mapError?: ErrorMapper
}

/**
 * The one place a thrown error becomes a response:
 * an `HttpError` answers as itself; anything `mapError` recognises answers as
 * what it maps to; anything else is reported to Sentry and answered 500 with
 * the route's fixed fallback message, so driver and database messages never
 * reach the client.
 */
export function toErrorResponse(error: unknown, context: ErrorContext): NextResponse<ErrorBody> {
  const known = error instanceof HttpError ? error : context.mapError?.(error)
  if (known) return errorResponse(known.status, known.message, { code: known.code, headers: known.headers })
  captureRouteException(error, { area: context.area, route: context.route, userId: context.userId })
  return errorResponse(500, context.fallback)
}
