import { redirect } from "next/navigation"

/** Where a browser holding the session of an account that no longer exists is sent to have it removed. */
export const END_SESSION_PATH = "/api/auth/session/end"

/** PostgREST's code for "`.single()` found no row". Any other error is a failed read, not a missing account. */
const NO_ROW = "PGRST116"

/**
 * For the signed-in layouts: a valid session whose `users` row is gone belongs
 * to an account deleted after the session token was issued (a moderation ban
 * deletes the account and its rows). The token itself cannot be withdrawn, it
 * simply stays valid until it expires, so the page would render empty. Send
 * the browser to `END_SESSION_PATH` instead, which checks with the Auth server
 * and removes the session cookies.
 *
 * Only a definite "no such row" counts. A read that failed for another reason
 * (network, database down) must not sign anyone out.
 */
export function redirectIfAccountGone(row: unknown, error: { code?: string } | null | undefined): void {
  if (!row && error?.code === NO_ROW) redirect(END_SESSION_PATH)
}
