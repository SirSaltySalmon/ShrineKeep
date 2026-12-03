/**
 * Read or write the cutover marker (lib/graph/cutover-marker.ts).
 *
 *   npm run graph:cutover-marker                           show whether the local Neo4j has it
 *   node --env-file=.env.local --import tsx scripts/graph/write-cutover-marker.ts --target env
 *                                                          show it for the instance in NEO4J_* (Aura)
 *   ... --write --yes                                      write it (idempotent)
 *
 * Write it only after `graph:verify` passed (docs/neo4j-cutover.md). From then
 * on the importer refuses this graph, and the graph may delete stored files
 * once GRAPH_OWNS_STORAGE=true. There is no command to remove it: that is a
 * deliberate manual step in the Neo4j console.
 */
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
import { readCutoverMarker, writeCutoverMarker } from "../../lib/graph/cutover-marker"
import { pointGraphAtLocalStack } from "../../lib/graph/testing/env"

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const target = argument("target") ?? "local"
  if (target !== "env") pointGraphAtLocalStack()
  const graph = { driver: getGraphDriver(), database: getGraphDatabase() }
  const where = target === "env" ? "the configured Neo4j" : "the local Neo4j"
  if (!process.argv.includes("--write")) {
    const marker = await readCutoverMarker(graph)
    console.log(
      marker ? `${where} carries the cutover marker, written at ${marker.at}.` : `${where} has no cutover marker.`
    )
    return
  }
  if (!process.argv.includes("--yes")) {
    throw new Error("Writing the marker makes the graph the record. Run graph:verify first, then add --yes.")
  }
  const marker = await writeCutoverMarker(graph)
  console.log(
    marker.created
      ? `Wrote the cutover marker to ${where} at ${marker.at}.`
      : `${where} already carried the marker (written at ${marker.at}).`
  )
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => closeGraphDriver())
