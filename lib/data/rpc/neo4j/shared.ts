/**
 * A Neo4j port of one SQL function. It receives the same named arguments the
 * SQL function takes (`p_actor_id`, ...) and returns the same JSON the SQL
 * function returns, so the cores that parse the result need no changes.
 *
 * Throw only for what the SQL function raises as an exception (use
 * `GraphDomainError` from `lib/graph/tx` for `P0001` cases). Everything the SQL
 * returns as an `{ ok: false, error }` envelope is returned, not thrown.
 */
export type GraphRpcHandler = (args: Record<string, unknown>) => Promise<unknown>

/** The envelope the cores treat as "try again later". Returned by handlers that are not ported yet. */
export function notPorted(): { ok: false; error: { code: "temporarily_unavailable"; status: 503 } } {
  return { ok: false, error: { code: "temporarily_unavailable", status: 503 } }
}

/** Envelope helpers matching the SQL functions' `jsonb_build_object('ok', ...)` results. */
export function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data }
}

export function fail(
  code: string,
  status: number,
  extra: Record<string, unknown> = {}
): { ok: false; error: Record<string, unknown> } {
  return { ok: false, error: { code, status, ...extra } }
}
