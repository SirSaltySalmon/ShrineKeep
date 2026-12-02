import neo4j, { Neo4jError, type ManagedTransaction } from "neo4j-driver"
import { getGraphDatabase, getGraphDriver } from "./driver"
import { reportGraphError } from "./observe"

export type GraphTx = ManagedTransaction
export type GraphRow = Record<string, unknown>
export type GraphParams = Record<string, unknown>

/**
 * Run `work` in one read transaction. The driver may retry `work` after a
 * transient failure, so it must not have side effects outside the database.
 */
export async function graphRead<T>(work: (tx: GraphTx) => Promise<T>): Promise<T> {
  try {
    const session = getGraphDriver().session({
      database: getGraphDatabase(),
      defaultAccessMode: neo4j.session.READ,
    })
    try {
      return await session.executeRead(work)
    } finally {
      await session.close()
    }
  } catch (error) {
    reportGraphError(error, { operation: "graphRead" })
    throw error
  }
}

/**
 * Run `work` in one write transaction: all of it commits or none of it.
 *
 * Retried by hand rather than by the driver's `executeWrite`, which also
 * retries when the connection drops during the commit, after the server may
 * already have applied it. A failure before the commit (the transaction is
 * rolled back) is retried like a read; a failure of the commit itself only
 * when the server says it rolled back (`isRetryableWriteError`). `work` may
 * run more than once, so it must not have side effects outside the database.
 */
export async function graphWrite<T>(work: (tx: GraphTx) => Promise<T>): Promise<T> {
  try {
    return await runWriteTransaction(work)
  } catch (error) {
    reportGraphError(error, { operation: "graphWrite" })
    throw error
  }
}

async function runWriteTransaction<T>(work: (tx: GraphTx) => Promise<T>): Promise<T> {
  const session = getGraphDriver().session({ database: getGraphDatabase() })
  try {
    for (let attempt = 0; ; attempt++) {
      const tx = session.beginTransaction()
      let committing = false
      try {
        // The callbacks only call `run`, which both transaction types share.
        const result = await work(tx as unknown as GraphTx)
        committing = true
        await tx.commit()
        return result
      } catch (error) {
        if (!committing && tx.isOpen()) await tx.rollback().catch(() => undefined)
        const retryable = committing ? isRetryableWriteError(error) : isRetryableReadError(error)
        if (attempt >= MAX_RETRIES || !retryable) throw error
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs("WRITE", attempt)))
      }
    }
  } finally {
    await session.close()
  }
}

/** Run one statement inside a transaction and return its rows as plain objects. Always pass parameters, never interpolate values. */
export async function rows(tx: GraphTx, cypher: string, params: GraphParams = {}): Promise<GraphRow[]> {
  const result = await tx.run(cypher, params)
  return result.records.map((record) => record.toObject() as GraphRow)
}

export interface ReadOptions {
  /** Abort the statement on the server after this many milliseconds. */
  timeoutMs?: number
  /**
   * `false` keeps a failure out of the error reporter. For probes such as
   * `/api/health` that answer with the failure themselves and run every few
   * seconds: reporting each one would flood the error service during an outage.
   */
  report?: boolean
}

/** Attempts after the first, for both reads and writes. */
const MAX_RETRIES = 2

/**
 * Whether an auto-commit WRITE may run again. Only when the server says it
 * rejected the statement and rolled it back: a `Neo.TransientError.*` code
 * (deadlock, lock timeout, leader switch, database briefly unavailable) or
 * expired credentials, which the server checks before running anything.
 *
 * Never on connection loss (`ServiceUnavailable`, `SessionExpired`): the
 * connection can drop after the server committed, and a second run would
 * apply the write twice. The driver remaps the transient codes that do not
 * mean "rolled back, safe to retry" (`Terminated`, `LockClientStopped`) to
 * client errors before they get here.
 */
export function isRetryableWriteError(error: unknown): boolean {
  if (!(error instanceof Neo4jError)) return false
  const code = error.code ?? ""
  return code.indexOf("Neo.TransientError.") === 0 || code === "Neo.ClientError.Security.AuthorizationExpired"
}

/** Reads retry on anything the driver calls retryable: running a read twice is harmless. */
export function isRetryableReadError(error: unknown): boolean {
  return neo4j.isRetryableError(error)
}

/** Delay before retry `attempt` (0-based): grows per attempt, with jitter so concurrent writers spread out. */
export function retryDelayMs(mode: "READ" | "WRITE", attempt: number, random: () => number = Math.random): number {
  if (mode === "READ") return 50 * (attempt + 1)
  return 50 * Math.pow(2, attempt) + Math.floor(random() * 50)
}

async function autoCommit(
  mode: "READ" | "WRITE",
  cypher: string,
  params: GraphParams,
  options: ReadOptions = {}
): Promise<GraphRow[]> {
  try {
    return await runAutoCommit(mode, cypher, params, options)
  } catch (error) {
    if (options.report !== false) reportGraphError(error, { operation: mode === "READ" ? "readRows" : "writeRows" })
    throw error
  }
}

async function runAutoCommit(
  mode: "READ" | "WRITE",
  cypher: string,
  params: GraphParams,
  options: ReadOptions
): Promise<GraphRow[]> {
  const driver = getGraphDriver()
  for (let attempt = 0; ; attempt++) {
    const session = driver.session({
      database: getGraphDatabase(),
      defaultAccessMode: mode === "READ" ? neo4j.session.READ : neo4j.session.WRITE,
    })
    try {
      const result = await session.run(
        cypher,
        params,
        options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : undefined
      )
      return result.records.map((record) => record.toObject() as GraphRow)
    } catch (error) {
      // The driver's own retry does not cover auto-commit `Session#run`.
      const retryable = mode === "READ" ? isRetryableReadError(error) : isRetryableWriteError(error)
      if (attempt >= MAX_RETRIES || !retryable) throw error
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(mode, attempt)))
    } finally {
      await session.close()
    }
  }
}

/**
 * One read statement, auto-committed: a single network round trip. A managed
 * transaction (`graphRead`) costs an extra round trip for the commit, which
 * roughly doubles latency against a remote instance, so prefer this for any
 * read that fits in one statement.
 */
export function readRows(cypher: string, params: GraphParams = {}, options: ReadOptions = {}): Promise<GraphRow[]> {
  return autoCommit("READ", cypher, params, options)
}

/**
 * One write statement, auto-committed: atomic on its own and a single round
 * trip. Start it with `LOCK_OWNER` or `LOCK_AND_BUMP_OWNER` so the account
 * lock is taken inside the same statement. Use `graphWrite` only when the
 * work needs application logic between statements.
 */
export function writeRows(cypher: string, params: GraphParams = {}): Promise<GraphRow[]> {
  return autoCommit("WRITE", cypher, params)
}

/**
 * Prefix for a single-statement write by one account. Takes the write lock on
 * that account (as `lockOwners` does) and leaves the node bound as `owner`.
 * Needs the `$userId` parameter. If the user has no node the statement
 * matches nothing and returns no rows: treat an empty result as "not found".
 */
export const LOCK_OWNER = "MATCH (owner:User {id: $userId}) SET owner.lock_nonce = randomUUID() WITH owner"

/** `LOCK_OWNER` plus the `sharing_revision` bump every content change owes. */
export const LOCK_AND_BUMP_OWNER =
  "MATCH (owner:User {id: $userId}) SET owner.lock_nonce = randomUUID(), owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1 WITH owner"

/** The acting user has no `User` node. Call `ensureGraphUser` at the request boundary. */
export class GraphUserMissingError extends Error {
  constructor(readonly userId: string) {
    super("graph_user_missing")
    this.name = "GraphUserMissingError"
  }
}

/**
 * Serialize writes for one or two accounts, the job `sharing_private.lock_accounts`
 * does in Postgres. Writing a property takes the node's write lock until the
 * transaction ends; ids are locked in sorted order so two transactions cannot
 * deadlock on each other. Call first in every write transaction.
 */
export async function lockOwners(tx: GraphTx, ...userIds: string[]): Promise<void> {
  const ids = Array.from(new Set(userIds)).sort()
  for (const id of ids) {
    const result = await tx.run("MATCH (u:User {id: $id}) SET u.lock_nonce = randomUUID() RETURN u.id AS id", { id })
    if (result.records.length === 0) throw new GraphUserMissingError(id)
  }
}

/**
 * Bump the owner's `sharing_revision`, which Postgres does from statement
 * triggers on every table that feeds a shared page. Call once per write
 * transaction that changes boxes, items, tags, photos, value history or
 * sharing settings. Returns the new revision.
 */
export async function bumpSharingRevision(tx: GraphTx, userId: string): Promise<number> {
  const result = await tx.run(
    "MATCH (u:User {id: $id}) SET u.sharing_revision = coalesce(u.sharing_revision, 0) + 1 RETURN u.sharing_revision AS revision",
    { id: userId }
  )
  if (result.records.length === 0) throw new GraphUserMissingError(userId)
  return result.records[0].get("revision") as number
}

/**
 * An error shaped like the ones PostgREST returns for `RAISE EXCEPTION ... P0001`,
 * so the existing mappers (`isPrivacyConflictError`, `itemCapErrorFromDb`) keep
 * working in neo4j mode. Messages in use: `privacy_conflict`,
 * `item_limit_reached:<count>:<cap>`.
 */
export class GraphDomainError extends Error {
  readonly code = "P0001"
  constructor(message: string) {
    super(message)
    this.name = "GraphDomainError"
  }
}
