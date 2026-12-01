import neo4j, { type Driver } from "neo4j-driver"

/**
 * One Neo4j driver per process. The driver owns a connection pool and is
 * expensive to create, so it is cached on `globalThis` (which also survives
 * Next.js dev-server module reloads). Server-only: never import from a client
 * component.
 */
const holderKey = Symbol.for("shrinekeep.graph.driver")
type Holder = { driver?: Driver; uri?: string }
const globalStore = globalThis as unknown as Record<symbol, Holder | undefined>
const holder: Holder = globalStore[holderKey] ?? (globalStore[holderKey] = {})

/** The database name. Always passed explicitly: it saves the driver a round trip per query. */
export function getGraphDatabase(): string {
  return process.env.NEO4J_DATABASE || "neo4j"
}

export function getGraphDriver(): Driver {
  const uri = process.env.NEO4J_URI
  const username = process.env.NEO4J_USERNAME
  const password = process.env.NEO4J_PASSWORD
  if (!uri || !username || !password) {
    throw new Error("Neo4j is not configured: set NEO4J_URI, NEO4J_USERNAME and NEO4J_PASSWORD")
  }
  if (holder.driver && holder.uri === uri) return holder.driver
  holder.driver = neo4j.driver(uri, neo4j.auth.basic(username, password), {
    // Counts and positions are far below 2^53; plain numbers keep rows JSON-friendly.
    disableLosslessIntegers: true,
    // Small pool: every serverless instance holds its own.
    maxConnectionPoolSize: Number(process.env.NEO4J_POOL_SIZE ?? 10),
    connectionAcquisitionTimeout: 15_000,
    maxConnectionLifetime: 30 * 60_000,
    userAgent: "shrinekeep",
  })
  holder.uri = uri
  return holder.driver
}

/** Close the pool. For scripts and tests; the app keeps the driver for the life of the process. */
export async function closeGraphDriver(): Promise<void> {
  const driver = holder.driver
  holder.driver = undefined
  holder.uri = undefined
  if (driver) await driver.close()
}
