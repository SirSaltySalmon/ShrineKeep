import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import type { User } from "@supabase/supabase-js"
import { cronSecret } from "@/lib/env"
import { isCronAuthorized } from "@/lib/http/cron"
import { errorResponse, toErrorResponse, UNAUTHORIZED_MESSAGE, type ErrorMapper } from "@/lib/http/errors"
import { requireMutableUser, writesFrozen, writesFrozenResponse } from "@/lib/judge/require-mutable-user"
import { requireModerator } from "@/lib/moderation/moderator-session"
import { applyModerationCors } from "@/lib/moderation/request-auth"
import { startRouteSpan } from "@/lib/monitoring/sentry"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser, type SessionUser } from "@/lib/supabase/session"
import type { Supabase } from "@/lib/supabase/types"

/**
 * Route wrappers. Each one authenticates, runs the handler, and maps anything
 * it throws through `toErrorResponse` (an `HttpError` answers as itself, the
 * rest goes to Sentry and answers 500 with `fallback`).
 *
 *   export const POST = withMutableUser(async ({ request, supabase, user }) => {
 *     const body = await parseBody(request, schema)
 *     return NextResponse.json(await doTheThing(supabase, user.id, body))
 *   }, { area: "items", route: "/api/items/move", fallback: "Failed to move item" })
 */

export interface RouteOptions {
  /** Sentry `area` tag and span `feature.area`, e.g. `items`. */
  area: string
  /** Sentry `route` tag, e.g. `/api/items/move`. */
  route: string
  /** The fixed 500 message for an unexpected error. */
  fallback: string
  /** Maps domain errors the route expects to an `HttpError`. */
  mapError?: ErrorMapper
  /** Runs the whole request in a Sentry `http.server` span with these name and `feature.operation`. */
  span?: { name: string; operation: string }
}

/** The second argument Next passes a route handler. Optional so tests of static routes can call `POST(request)`. */
export interface RouteContext<P> {
  params: Promise<P>
}

export type RouteHandler<P> = (request: NextRequest, context?: RouteContext<P>) => Promise<Response>

export interface RouteArgs<P> {
  request: NextRequest
  /** The dynamic segments. Rejects when the route was called without a context (only possible in a test). */
  readonly params: Promise<P>
}

export interface MutableUserArgs<P> extends RouteArgs<P> {
  supabase: Supabase
  user: User
}

export interface SessionUserArgs<P> extends RouteArgs<P> {
  supabase: Supabase
  user: SessionUser
}

export interface ModeratorArgs<P> extends RouteArgs<P> {
  moderator: { id: string; email: string }
}

/** `params` is read lazily so a static route called without a context never creates a rejected promise. */
function routeArgs<P>(request: NextRequest, context: RouteContext<P> | undefined): RouteArgs<P> {
  return {
    request,
    get params() {
      return context ? context.params : Promise.reject(new Error("Route handler called without a context"))
    },
  }
}

/** Runs `work` in the optional span and maps what it throws. `work` records the user for Sentry once known. */
function guarded(
  options: RouteOptions,
  work: (identify: (userId: string) => void) => Promise<Response>
): Promise<Response> {
  let userId: string | null = null
  const attempt = async () => {
    try {
      return await work((id) => {
        userId = id
      })
    } catch (error) {
      return toErrorResponse(error, { ...options, userId })
    }
  }
  if (!options.span) return attempt()
  return startRouteSpan(
    options.span.name,
    "http.server",
    { "feature.area": options.area, "feature.operation": options.span.operation },
    attempt
  )
}

/**
 * For routes that change domain data. Same checks, order and answers as
 * `requireMutableUser`: 503 `writes_frozen` during the cutover freeze, 401
 * `Unauthorized` without a session (verified with the Auth server), the
 * sandbox-expired answer for an expired sandbox.
 */
export function withMutableUser<P = unknown>(
  handler: (args: MutableUserArgs<P>) => Promise<Response>,
  options: RouteOptions
): RouteHandler<P> {
  return (request, context) =>
    guarded(options, async (identify) => {
      const session = await requireMutableUser()
      if (!session.ok) return session.response
      identify(session.user.id)
      return handler(Object.assign(routeArgs(request, context), { supabase: session.supabase, user: session.user }))
    })
}

export interface SessionUserOptions extends RouteOptions {
  /**
   * `local` (default) verifies the JWT locally with `readSessionUser`: reads only.
   * `auth-server` asks Supabase Auth (`getUser()`): for anything that charges,
   * changes credentials or otherwise must see a revoked session.
   */
  verify?: "local" | "auth-server"
}

async function sessionUser(supabase: Supabase, verify: "local" | "auth-server"): Promise<SessionUser | null> {
  if (verify === "local") return readSessionUser(supabase.auth)
  const {
    data: { user },
  } = await supabase.auth.getUser()
  return user ? { id: user.id, email: user.email ?? null } : null
}

/**
 * For signed-in routes that do not change domain data (no write freeze).
 * 401 `{ error: "Unauthorized" }` without a session.
 */
export function withSessionUser<P = unknown>(
  handler: (args: SessionUserArgs<P>) => Promise<Response>,
  options: SessionUserOptions
): RouteHandler<P> {
  return (request, context) =>
    guarded(options, async (identify) => {
      const supabase = await createSupabaseServerClient()
      const user = await sessionUser(supabase, options.verify ?? "local")
      if (!user) return errorResponse(401, UNAUTHORIZED_MESSAGE)
      identify(user.id)
      return handler(Object.assign(routeArgs(request, context), { supabase, user }))
    })
}

/** Copies the moderation CORS headers (if the origin is allowed) onto any response. */
function withModerationCors(request: NextRequest, response: Response): Response {
  const cors = applyModerationCors(request, new NextResponse(null)).headers
  const copyOnto = (target: Response) => {
    cors.forEach((value, name) => target.headers.set(name, value))
    return target
  }
  try {
    return copyOnto(response)
  } catch {
    // A redirect or a fetched response has immutable headers; answer with a copy we may change.
    return copyOnto(new Response(response.body, response))
  }
}

function moderatorRoute<P>(
  handler: (args: ModeratorArgs<P>) => Promise<Response>,
  options: RouteOptions,
  mutable: boolean
): RouteHandler<P> {
  return async (request, context) => {
    const response = await guarded(options, async (identify) => {
      const mod = await requireModerator(request)
      if (!mod.ok) return mod.response
      if (mutable && writesFrozen()) return writesFrozenResponse()
      identify(mod.user.id)
      return handler(Object.assign(routeArgs(request, context), { moderator: { id: mod.user.id, email: mod.email } }))
    })
    return withModerationCors(request, response)
  }
}

/**
 * For moderation routes that change nothing in the domain data (lookups,
 * billing). Same answers as `requireModerator`: 503 when no moderators are
 * configured, 401 without a session, 403 for a non-moderator. Every response,
 * errors included, carries the moderation CORS headers.
 */
export function withModerator<P = unknown>(
  handler: (args: ModeratorArgs<P>) => Promise<Response>,
  options: RouteOptions
): RouteHandler<P> {
  return moderatorRoute(handler, options, false)
}

/** `withModerator` for moderation routes that write domain data: also 503 `writes_frozen` during the freeze. */
export function withMutableModerator<P = unknown>(
  handler: (args: ModeratorArgs<P>) => Promise<Response>,
  options: RouteOptions
): RouteHandler<P> {
  return moderatorRoute(handler, options, true)
}

export interface CronOptions extends RouteOptions {
  /** The bearer secret. Defaults to `CRON_SECRET`. */
  secret?: () => string | undefined
  /** The answer to a missing or wrong secret. Defaults to a plain-text 401 `Unauthorized`. */
  unauthorized?: () => Response
}

/**
 * For cron and worker routes: requires `Authorization: Bearer <secret>`,
 * compared in constant time. An unset secret rejects every request.
 */
export function withCron<P = unknown>(
  handler: (args: RouteArgs<P>) => Promise<Response>,
  options: CronOptions
): RouteHandler<P> {
  return (request, context) =>
    guarded(options, async () => {
      const secret = options.secret ? options.secret() : cronSecret()
      if (!isCronAuthorized(request.headers.get("authorization"), secret)) {
        return options.unauthorized ? options.unauthorized() : new Response(UNAUTHORIZED_MESSAGE, { status: 401 })
      }
      return handler(routeArgs(request, context))
    })
}
