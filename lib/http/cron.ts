import { createHash, timingSafeEqual } from "node:crypto"

/** Longest `Authorization` header worth hashing; anything longer is rejected outright. */
const MAX_HEADER_LENGTH = 1024

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

/**
 * True when `authorization` is exactly `Bearer <secret>`. Compares SHA-256
 * digests with `timingSafeEqual`, so the time taken says nothing about how
 * much of the header matched or how long the secret is. False when no secret
 * is configured: an unset secret never opens a cron route.
 */
export function isCronAuthorized(authorization: string | null, secret: string | undefined): boolean {
  if (!secret || !authorization || authorization.length > MAX_HEADER_LENGTH) return false
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))
}
