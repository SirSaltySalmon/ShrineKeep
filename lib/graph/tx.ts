import neo4j, { type ManagedTransaction } from "neo4j-driver"
import { getGraphDatabase, getGraphDriver } from "./driver"

export type GraphTx = ManagedTransaction
export type GraphRow = Record<string, unknown>
export type GraphParams = Record<string, unknown>

/**
 * Run `work` in one read transaction. The driver may retry `work` after a
 * transient failure, so it must not have side effects outside the database.
 */
export async function graphRead<T>(work: (tx: GraphTx) => Promise<T>): Promise<T> {
  const session = getGraphDriver().session({
    database: getGraphDatabase(),
    defaultAccessMode: neo4j.session.READ,
  })
  try {
    return await session.executeRead(work)
  } finally {
    await session.close()
  }
}

/** Run `work` in one write transaction: all of it commits or none of it. Retried on deadlock. */
export async function graphWrite<T>(work: (tx: GraphTx) => Promise<T>): Promise<T> {
  const session = getGraphDriver().session({ database: getGraphDatabase() })
  try {
    return await session.executeWrite(work)
  } finally {
    await session.close()
  }
}

/** Run one statement inside a transaction and return its rows as plain objects. Always pass parameters, never interpolate values. */
export async function rows(tx: GraphTx, cypher: string, params: GraphParams = {}): Promise<GraphRow[]> {
  const result = await tx.run(cypher, params)
  return result.records.map((record) => record.toObject() as GraphRow)
}

/** One read statement in its own transaction. */
export function readRows(cypher: string, params: GraphParams = {}): Promise<GraphRow[]> {
  return graphRead((tx) => rows(tx, cypher, params))
}

/** One write statement in its own transaction. */
export function writeRows(cypher: string, params: GraphParams = {}): Promise<GraphRow[]> {
  return graphWrite((tx) => rows(tx, cypher, params))
}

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
