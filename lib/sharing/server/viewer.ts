import { GUEST_VIEWER, type OperationResult, type PublishedViewer } from "../contracts"
import { readSessionUser, readTokenUser, type SessionAuth } from "@/lib/supabase/session"

export interface ViewerAuth {
  getUser(token?: string): Promise<{ data: { user: { id: string } | null }; error: unknown }>
  getClaims?: SessionAuth["getClaims"]
}

/**
 * How the viewer's credentials are checked. `"auth-server"` (the default) asks
 * Supabase Auth on every request. `"local"` verifies the JWT with `getClaims()`,
 * which skips the round trip when the project signs with an asymmetric key; it
 * does not notice a user deleted after the token was issued, so pass it only
 * from read paths. Writes keep the default.
 */
export type ViewerVerification = "auth-server" | "local"

const denied = { ok: false, error: { code: "authentication_required", status: 401 } } as const
const guest = { ok: true, data: GUEST_VIEWER } as const

function verifiedUser(result: {
  data: { user: { id: string } | null }
  error: unknown
}): OperationResult<PublishedViewer> {
  return !result.error && result.data.user
    ? { ok: true, data: { kind: "authenticated", userId: result.data.user.id } }
    : denied
}

/**
 * Explicit Bearer credentials must verify or the request is 401.
 * Cookie sessions that cannot be verified are guests on published reads.
 * Identified blocked users still deny after a successful getUser.
 */
export async function resolvePublishedViewer(
  auth: ViewerAuth,
  authorization: string | null,
  hasAuthCookie: boolean,
  opts: { verify?: ViewerVerification } = {}
): Promise<OperationResult<PublishedViewer>> {
  const local = opts.verify === "local"
  if (authorization !== null) {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization)
    if (!match) return denied
    if (local) {
      const user = await readTokenUser(auth, match[1])
      return user ? { ok: true, data: { kind: "authenticated", userId: user.id } } : denied
    }
    return verifiedUser(await auth.getUser(match[1]))
  }
  if (!hasAuthCookie) return guest
  if (local) {
    const user = await readSessionUser(auth)
    return user ? { ok: true, data: { kind: "authenticated", userId: user.id } } : guest
  }
  const result = await auth.getUser()
  return !result.error && result.data.user
    ? { ok: true, data: { kind: "authenticated", userId: result.data.user.id } }
    : guest
}

/** HTML published surfaces never login-wall. Unverified credentials see the guest projection. */
export function publishedViewerOrGuest(result: OperationResult<PublishedViewer>): PublishedViewer {
  return result.ok ? result.data : GUEST_VIEWER
}
