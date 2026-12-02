import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { redirectWithCookies } from "@/lib/judge/session-response"

export const runtime = "nodejs"

/** The Supabase session cookie, whole or in numbered chunks. */
const SESSION_COOKIE = /^sb-.+-auth-token(?:\.\d+)?$/

/**
 * Removes the browser's session when its account no longer exists, then sends
 * it to the notice at `/auth/account-removed`. The signed-in layouts redirect here when a valid
 * session has no `users` row (`redirectIfAccountGone`).
 *
 * An issued session token cannot be revoked: it stays valid until it expires.
 * What can be done is to stop this browser presenting it, by clearing its
 * cookies.
 *
 * This is a GET that signs out, so it must not be usable to sign out someone
 * whose account is fine. It asks the Auth server (not the token) whether the
 * user still exists and checks the profile row again; an intact account is
 * sent back to the dashboard untouched.
 */
export async function GET(request: NextRequest) {
  const supabase = await createSupabaseServerClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (user) {
    const { data: row, error } = await supabase.from("users").select("id").eq("id", user.id).maybeSingle()
    // Could not tell: do not sign out on a failed read, and do not bounce back to a page that sent us here.
    if (error) return new NextResponse("Service unavailable", { status: 503 })
    if (row) return NextResponse.redirect(new URL("/dashboard", request.url))
  }

  const { response, supabase: cookieClient } = redirectWithCookies(request, "/auth/account-removed")
  // Local scope: this browser only. The Auth server may refuse (the user is gone), which is fine.
  await cookieClient.auth.signOut({ scope: "local" }).catch(() => undefined)
  // Whatever the sign-out call did, the cookies must not survive.
  request.cookies.getAll().forEach((cookie) => {
    if (SESSION_COOKIE.test(cookie.name)) response.cookies.set(cookie.name, "", { path: "/", maxAge: 0 })
  })
  return response
}
