/**
 * The one way client code calls the app's API routes. `requestJson` sends the
 * request, reads the JSON body and either returns it or throws an `ApiError`
 * carrying the status, the error `code` and the body the route answered with.
 *
 * Routes answer errors as `{ error: string, code?: string }`. The free-tier item
 * cap answers 403 `{ error: "item_limit_reached", currentCount, cap }`
 * (`lib/api/item-cap-error.ts`); `isItemCapError` recognises it.
 */

export const ITEM_CAP_ERROR_CODE = "item_limit_reached"

/** Message of the `ApiError` thrown when the request never reached the server. */
export const NETWORK_ERROR_MESSAGE = "Could not reach the server. Check your connection and try again."

const UNEXPECTED_RESPONSE_MESSAGE = "The server sent an unexpected response."

export class ApiError extends Error {
  /** HTTP status, or 0 when the request never got an answer. */
  readonly status: number
  /** The body's `code`, or its `error` when that is a code such as `item_limit_reached`. */
  readonly code: string | undefined
  /** The parsed response body (null when it was empty or not JSON). */
  readonly body: unknown

  constructor(message: string, options: { status: number; code?: string; body?: unknown; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = "ApiError"
    this.status = options.status
    this.code = options.code
    this.body = options.body ?? null
  }
}

export interface ItemCapDetails {
  currentCount: number
  cap: number
}

export type ItemCapApiError = ApiError & { code: typeof ITEM_CAP_ERROR_CODE }

/** True for the 403 the server answers when the free-tier item cap rejects a write. */
export function isItemCapError(error: unknown): error is ItemCapApiError {
  return error instanceof ApiError && error.status === 403 && error.code === ITEM_CAP_ERROR_CODE
}

/** The count and cap from an item-cap error, or null when the body does not carry them. */
export function itemCapDetails(error: unknown): ItemCapDetails | null {
  if (!isItemCapError(error) || !isRecord(error.body)) return null
  const { currentCount, cap } = error.body
  return typeof currentCount === "number" && typeof cap === "number" ? { currentCount, cap } : null
}

/** A message to show for any thrown value, with `fallback` when it has none. */
export function errorMessage(error: unknown, fallback = "Something went wrong. Please try again."): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

export interface RequestJsonInit<T> extends Omit<RequestInit, "body"> {
  /** Sent as the JSON body, with `Content-Type: application/json`. */
  json?: unknown
  /** A raw body (FormData, Blob, text). Ignored when `json` is given. */
  body?: BodyInit | null
  /**
   * Parses the success body (a zod schema's `parse`, for instance). Without it the
   * body is returned as `T` unchecked, so pass one for data the UI relies on.
   */
  parse?: (data: unknown) => T
  /** Error message when the response has no `error` string. Default: "Request failed (<status>)". */
  fallbackMessage?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * True when the request stopped because the caller aborted it: `controller.abort(reason)`
 * rejects with the reason itself, and `AbortSignal.timeout()` with a `TimeoutError`.
 */
function isAbort(error: unknown, signal: AbortSignal | null | undefined): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
}

/** An abort as it came; any other transport failure as a status-0 ApiError. */
function transportError(error: unknown, signal: AbortSignal | null | undefined): unknown {
  if (isAbort(error, signal)) return error
  // fetch rejects with browser-specific text ("Failed to fetch", "Load failed").
  return new ApiError(NETWORK_ERROR_MESSAGE, { status: 0, cause: error })
}

/** The parsed body; `json: false` when there was a body and it was not JSON. */
async function readBody(
  response: Response,
  signal: AbortSignal | null | undefined
): Promise<{ data: unknown; json: boolean }> {
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    // The connection dropped or the caller aborted mid-body: that is not an empty answer.
    throw transportError(error, signal)
  }
  if (!text) return { data: null, json: true }
  try {
    return { data: JSON.parse(text) as unknown, json: true }
  } catch {
    return { data: null, json: false }
  }
}

function buildInit<T>(init: RequestJsonInit<T>): RequestInit {
  const { json, body, parse: _parse, fallbackMessage: _fallback, headers, ...rest } = init
  if (json === undefined) return { ...rest, headers, body }
  const merged = new Headers(headers)
  if (!merged.has("Content-Type")) merged.set("Content-Type", "application/json")
  return { ...rest, headers: merged, body: JSON.stringify(json) }
}

function errorFromResponse(response: Response, body: unknown, fallbackMessage: string | undefined): ApiError {
  const error = isRecord(body) && typeof body.error === "string" && body.error ? body.error : undefined
  const code = isRecord(body) && typeof body.code === "string" ? body.code : undefined
  if (response.status === 403 && error === ITEM_CAP_ERROR_CODE) {
    return new ApiError("Your plan's item limit is reached.", { status: 403, code: ITEM_CAP_ERROR_CODE, body })
  }
  const message = error ?? fallbackMessage ?? `Request failed (${response.status})`
  return new ApiError(message, { status: response.status, code, body })
}

/**
 * Fetch `input` and return its JSON body. Throws `ApiError` when the request
 * fails to send or its body cannot be read (status 0), the status is not 2xx, or a
 * 2xx body is not JSON or fails `parse`. An abort or timeout is rethrown untouched.
 * An empty 2xx body (a 204, say) resolves to null.
 */
export async function requestJson<T = unknown>(input: string, init: RequestJsonInit<T> = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(input, buildInit(init))
  } catch (error) {
    // An abort is the caller's decision, not a failure to report, so it is rethrown as is.
    throw transportError(error, init.signal)
  }

  const { data, json } = await readBody(response, init.signal)
  if (!response.ok) throw errorFromResponse(response, data, init.fallbackMessage)
  if (!json) throw new ApiError(UNEXPECTED_RESPONSE_MESSAGE, { status: response.status })
  // Without `parse` the caller's T is trusted, as documented on `RequestJsonInit.parse`.
  if (!init.parse) return data as T
  try {
    return init.parse(data)
  } catch (error) {
    // A schema error's text (zod's issue dump) is not something to show a user.
    throw new ApiError(UNEXPECTED_RESPONSE_MESSAGE, { status: response.status, body: data, cause: error })
  }
}
