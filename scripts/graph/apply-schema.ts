/**
 * Create the graph constraints and indexes.
 *
 *   npm run graph:schema                       local Neo4j from bench/docker-compose.yml
 *   node --env-file=.env.local --import tsx scripts/graph/apply-schema.ts --target env
 *                                              the instance in NEO4J_* (Aura)
 *
 * Idempotent. Never prints credentials.
 */
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
import { applyGraphSchema, GRAPH_SCHEMA_STATEMENTS } from "../../lib/graph/schema"
import { pointGraphAtLocalStack } from "../../lib/graph/testing/env"

const target = process.argv.includes("--target") ? process.argv[process.argv.indexOf("--target") + 1] : "local"

async function main() {
  if (target !== "env") pointGraphAtLocalStack()
  const driver = getGraphDriver()
  await applyGraphSchema(driver, getGraphDatabase())
  console.log(
    `Applied ${GRAPH_SCHEMA_STATEMENTS.length} schema statements to the ${target === "env" ? "configured" : "local"} Neo4j.`
  )
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => closeGraphDriver())
