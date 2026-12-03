/**
 * Copy users and their collections from a Postgres database into Neo4j.
 *
 *   npm run graph:import                                  local Postgres -> local Neo4j, every user (empty graph only)
 *   npm run graph:import -- --wipe-all                    delete every node first, then import every user
 *   npm run graph:import -- --users <id>,<id>             only these users (replaces their subgraphs)
 *   node --env-file=.env.local --import tsx scripts/graph/import.ts --target env
 *                                                         local Postgres -> the instance in NEO4J_* (Aura)
 *
 * The source is always a Postgres connection string: the local stack by
 * default, or `--pg <url>` / `GRAPH_IMPORT_PG_URL`. Importing a user replaces
 * that user's graph. Emails are never copied. Never prints credentials.
 *
 * Guard (lib/graph/import/guard.ts): a graph that carries the cutover marker
 * is refused, with no override. A full import needs an empty graph or
 * `--wipe-all`. Scoped `--users` imports work on any graph without the marker.
 */
import pg from "pg"
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
import { hasCutoverMarker } from "../../lib/graph/cutover-marker"
import { decideImport, graphImportChecks, wipeEntireGraph } from "../../lib/graph/import/guard"
import { importUsersFromPostgres } from "../../lib/graph/import/import-users"
import { applyGraphSchema } from "../../lib/graph/schema"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../../lib/graph/testing/env"

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const target = argument("target") ?? "local"
  if (target !== "env") pointGraphAtLocalStack()
  const pgUrl = argument("pg") ?? process.env.GRAPH_IMPORT_PG_URL ?? LOCAL_STACK.pgUrl
  const usersGiven = process.argv.includes("--users")
  const users = argument("users")
  const userIds = users
    ? users
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : []
  if (usersGiven && (userIds.length === 0 || users?.startsWith("--")))
    throw new Error("--users needs a comma-separated list of user ids.")
  const wipeAll = process.argv.includes("--wipe-all")
  const driver = getGraphDriver()
  const database = getGraphDatabase()

  const decision = await decideImport({ scoped: usersGiven, wipeAll }, graphImportChecks(driver, database))
  if (decision.action === "refuse") throw new Error(`Import refused: ${decision.reason}`)
  if (decision.wipeAll) {
    const removed = await wipeEntireGraph(driver, database)
    console.log(`Wiped the graph: ${removed} node(s) removed.`)
  }
  // Checked again right before writing: a marker written while this ran still stops it.
  if (await hasCutoverMarker({ driver, database })) throw new Error("Import refused: the cutover marker appeared.")

  const pool = new pg.Pool({ connectionString: pgUrl, max: 4 })
  try {
    await applyGraphSchema(driver, database)
    const counts = await importUsersFromPostgres({
      pg: pool,
      driver,
      database,
      userIds: usersGiven ? userIds : undefined,
      log: (message) => console.log(message),
    })
    console.log(`Imported into the ${target === "env" ? "configured" : "local"} Neo4j: ${JSON.stringify(counts)}`)
  } finally {
    await pool.end()
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => closeGraphDriver())
