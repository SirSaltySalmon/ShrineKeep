import { getDataBackend } from "@/lib/data/backend"

/**
 * Errors shaped like the ones PostgREST returns for Postgres failures that are
 * not `RAISE EXCEPTION ... P0001` (those use `GraphDomainError`): a cast that
 * fails, a NOT NULL or unique violation. Neo4j mode raises them where the
 * Supabase path gets them from the database, with the same message and code.
 */
export class PgLikeError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message)
    this.name = "PgLikeError"
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuidText(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** `'<text>'::uuid`: the id lower-cased as the graph stores it, or Postgres' cast error. */
export function castUuid(text: string): string {
  if (!isUuidText(text)) throw new PgLikeError(`invalid input syntax for type uuid: "${text}"`, "22P02")
  return text.toLowerCase()
}

/** The same check for ids passed to `.in()` / `.eq()` on a uuid column, which PostgREST casts the same way. */
export function castUuidList(ids: string[]): string[] {
  return ids.map((id) => castUuid(String(id)))
}

export function notNullViolation(column: string, relation: string): PgLikeError {
  return new PgLikeError(
    `null value in column "${column}" of relation "${relation}" violates not-null constraint`,
    "23502"
  )
}

/**
 * The error a route rethrows after an rpc failure. supabase-js hands back a
 * `PostgrestError`, which is an `Error`, so routes show its message; the graph
 * router (`callGraphRpc`) reports `{ message, code }` as a plain object, which
 * routes would replace with their generic message. Wrap that one so both
 * backends surface the same text. Anything else is returned unchanged.
 */
export function rpcErrorAsThrowable(error: unknown): unknown {
  if (error instanceof Error || typeof error !== "object" || error === null) return error
  if (getDataBackend() !== "neo4j") return error
  const { message, code } = error as { message?: unknown; code?: unknown }
  if (typeof message !== "string") return error
  return Object.assign(new Error(message), { code })
}
