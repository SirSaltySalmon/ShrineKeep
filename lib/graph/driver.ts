import neo4j, { type Driver } from "neo4j-driver"

/**
 * One Neo4j driver per process. The driver owns a connection pool and is
 * expensive to create, so it is cached on `globalThis` (which also survives
 * Next.js dev-server module reloads). Server-only: never import from a client
 * component.
 */
const holderKey = Symbol.for("shrinekeep.graph.driver")
type Holder = { driver?: Driver; key?: string }
const globalStore = globalThis as unknown as Record<symbol, Holder | undefined>
const holder: Holder = globalStore[holderKey] ?? (globalStore[holderKey] = {})

/** The database name. Always passed explicitly: it saves the driver a round trip per query. */
export function getGraphDatabase(): string {
  return process.env.NEO4J_DATABASE || "neo4j"
}

/** Raised when the `NEO4J_*` variables are missing. */
export class GraphNotConfiguredError extends Error {
  constructor() {
    super("Neo4j is not configured: set NEO4J_URI, NEO4J_USERNAME and NEO4J_PASSWORD")
    this.name = "GraphNotConfiguredError"
  }
}

/** Whether the `NEO4J_*` variables are set, without creating a driver. */
export function isGraphConfigured(): boolean {
  return Boolean(process.env.NEO4J_URI && process.env.NEO4J_USERNAME && process.env.NEO4J_PASSWORD)
}

export function getGraphDriver(): Driver {
  const uri = process.env.NEO4J_URI
  const username = process.env.NEO4J_USERNAME
  const password = process.env.NEO4J_PASSWORD
  if (!uri || !username || !password) {
    throw new GraphNotConfiguredError()
  }
  const key = JSON.stringify([uri, username, password])
  if (holder.driver && holder.key === key) return holder.driver
  // Different target: let the old pool drain instead of leaking its connections.
  if (holder.driver) void holder.driver.close().catch(() => {})
  holder.driver = neo4j.driver(uri, neo4j.auth.basic(username, password), {
    // Counts and positions are far below 2^53; plain numbers keep rows JSON-friendly.
    disableLosslessIntegers: true,
    // Small pool: every serverless instance holds its own.
    maxConnectionPoolSize: Number(process.env.NEO4J_POOL_SIZE ?? 10),
    // Fail fast when the server is unreachable instead of holding the request
    // for the driver's 30 s default. Acquisition must be at least the connect
    // timeout, or the driver warns and a connect attempt can outlive it.
    connectionTimeout: 5_000,
    connectionAcquisitionTimeout: 10_000,
    // A pooled connection idle this long is pinged before reuse, so one that a
    // proxy or Aura closed quietly is replaced instead of failing a request.
    connectionLivenessCheckTimeout: 30_000,
    // Bounds the driver's own retries of managed read transactions (`graphRead`).
    maxTransactionRetryTime: 10_000,
    maxConnectionLifetime: 30 * 60_000,
    userAgent: "shrinekeep",
  })
  holder.key = key
  return holder.driver
}

/** Close the pool. For scripts and tests; the app keeps the driver for the life of the process. */
export async function closeGraphDriver(): Promise<void> {
  const driver = holder.driver
  holder.driver = undefined
  holder.key = undefined
  if (driver) await driver.close()
}
