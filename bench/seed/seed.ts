/**
 * Generate the synthetic benchmark data in the local Postgres, then copy it to
 * the local Neo4j with the same importer the real migration uses.
 *
 *   npm run bench:seed -- --scale s        one scale (s, m or l)
 *   npm run bench:seed -- --scale all      all three
 *   npm run bench:seed -- --scale m --skip-graph   Postgres only
 */
import pg from "pg"
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
import { importUsersFromPostgres } from "../../lib/graph/import/import-users"
import { applyGraphSchema } from "../../lib/graph/schema"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../../lib/graph/testing/env"
import { allUserIds, generateScale, SCALE_NAMES, type ScaleName } from "./generate"

pointGraphAtLocalStack()

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const requested = argument("scale") ?? "s"
  const scales = requested === "all" ? SCALE_NAMES : [requested as ScaleName]
  for (const scale of scales) {
    if (SCALE_NAMES.indexOf(scale) < 0) throw new Error(`Unknown scale "${scale}". Use s, m, l or all.`)
  }
  const skipGraph = process.argv.includes("--skip-graph")
  const pool = new pg.Pool({ connectionString: LOCAL_STACK.pgUrl, max: 4 })
  try {
    for (const scale of scales) {
      const started = Date.now()
      const client = await pool.connect()
      try {
        const counts = await generateScale(client, scale, (message) => console.log(`[${scale}] ${message}`))
        await client.query("ANALYZE")
        console.log(`[${scale}] postgres: ${JSON.stringify(counts)} in ${Math.round((Date.now() - started) / 1000)}s`)
      } finally {
        client.release()
      }
      if (skipGraph) continue
      const importStarted = Date.now()
      const driver = getGraphDriver()
      await applyGraphSchema(driver, getGraphDatabase())
      const imported = await importUsersFromPostgres({
        pg: pool,
        driver,
        database: getGraphDatabase(),
        userIds: allUserIds(scale),
        log: (message) => console.log(`[${scale}] neo4j: ${message}`),
      })
      console.log(
        `[${scale}] neo4j: ${JSON.stringify(imported)} in ${Math.round((Date.now() - importStarted) / 1000)}s`
      )
    }
  } finally {
    await pool.end()
    await closeGraphDriver()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
