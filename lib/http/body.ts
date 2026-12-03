import type { z } from "zod"
import { HttpError } from "@/lib/http/errors"

/** The 400 message for a body that is not JSON at all. */
export const INVALID_JSON_MESSAGE = "Invalid JSON body"

/** The 400 message for a body over the `maxBytes` limit. */
export const BODY_TOO_LARGE_MESSAGE = "Request body too large"

export type LimitedJson = { ok: true; value: unknown } | { ok: false; reason: "no_body" | "too_large" | "invalid_json" }

/** True when the request says its body is JSON (`application/json`, parameters ignored). */
export function hasJsonContentType(request: Request): boolean {
  return request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json"
}

/**
 * Reads at most `maxBytes` of the body and parses it as JSON. Stops reading
 * (and cancels the stream) as soon as the limit is passed, so an oversized
 * body is never buffered whole.
 */
export async function readJsonWithLimit(request: Request, maxBytes: number): Promise<LimitedJson> {
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, reason: "no_body" }
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: "too_large" }
      }
      chunks.push(chunk.value)
    }
  } catch {
    // The client went away mid-upload: there is no complete body to parse.
    return { ok: false, reason: "invalid_json" }
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }
  } catch {
    return { ok: false, reason: "invalid_json" }
  }
}

export interface ParseBodyOptions {
  /** Read at most this many bytes; a larger body is a 400 (`BODY_TOO_LARGE_MESSAGE`). */
  maxBytes?: number
  /** One message for every schema failure, instead of the first issue's message. */
  invalidMessage?: string
  /** Optional `code` on the 400 body. */
  code?: string
}

async function readJson(request: Request, maxBytes: number | undefined): Promise<unknown> {
  if (maxBytes === undefined) {
    try {
      return await request.json()
    } catch {
      throw new HttpError(400, INVALID_JSON_MESSAGE)
    }
  }
  const read = await readJsonWithLimit(request, maxBytes)
  if (read.ok) return read.value
  throw new HttpError(400, read.reason === "too_large" ? BODY_TOO_LARGE_MESSAGE : INVALID_JSON_MESSAGE)
}

/**
 * Reads the JSON body and parses it with `schema`. Throws an `HttpError` 400
 * for a body that is missing, not JSON, too large or does not match; the
 * message of a mismatch is the first issue's (set it in the schema with
 * `{ error: "..." }`) unless `invalidMessage` is given.
 */
export async function parseBody<S extends z.ZodType>(
  request: Request,
  schema: S,
  options: ParseBodyOptions = {}
): Promise<z.output<S>> {
  const value = await readJson(request, options.maxBytes)
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const message = options.invalidMessage ?? parsed.error.issues[0]?.message ?? "Invalid request body"
  throw new HttpError(400, message, { code: options.code })
}
