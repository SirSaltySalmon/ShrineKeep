/**
 * Copy users and their collections from a Postgres database into Neo4j.
 *
 *   npm run graph:import                                  local Postgres -> local Neo4j, every user
 *   npm run graph:import -- --users <id>,<id>             only these users
 *   node --env-file=.env.local --import tsx scripts/graph/import.ts --target env
 *                                                         local Postgres -> the instance in NEO4J_* (Aura)
 *
 * The source is always a Postgres connection string: the local stack by
 * default, or `--pg <url>` / `GRAPH_IMPORT_PG_URL`. Importing a user replaces
 * that user's graph. Emails are never copied. Never prints credentials.
 */
import pg from "pg"
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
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
  const users = argument("users")
  const pool = new pg.Pool({ connectionString: pgUrl, max: 4 })
  try {
    const driver = getGraphDriver()
    await applyGraphSchema(driver, getGraphDatabase())
    const counts = await importUsersFromPostgres({
      pg: pool,
      driver,
      database: getGraphDatabase(),
      userIds: users ? users.split(",").map((id) => id.trim()).filter(Boolean) : undefined,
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
