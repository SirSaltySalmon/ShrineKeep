const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Account ids reach Cypher only as lower-cased UUIDs. */
export function normalizeAccountId(userId: string): string {
  if (typeof userId !== "string" || !UUID_RE.test(userId)) {
    throw new Error("account: user id must be a UUID")
  }
  return userId.toLowerCase()
}
