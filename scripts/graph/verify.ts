/**
 * Compare a Postgres database with a Neo4j graph after an import.
 *
 *   npm run graph:verify                                   local Postgres against the local Neo4j
 *   npm run graph:verify -- --pg <url>                     another Postgres (or GRAPH_VERIFY_PG_URL)
 *   node --env-file=.env.local --import tsx scripts/graph/verify.ts --target env --pg <url>
 *                                                          against the instance in NEO4J_* (Aura)
 *
 *   --users <id>,<id>   only these users
 *   --show-ids          list the ids of users whose content differs (at most 50)
 *   --concurrency <n>   users compared at once (default 4)
 *
 * Checks counts per table and label, and a content hash per user of their
 * collection and the social rows that touch them (lib/graph/verify/verify.ts).
 * Exits 1 on any mismatch. Prints counts and section names only, never row
 * contents or credentials.
 */
import pg from "pg"
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../../lib/graph/driver"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../../lib/graph/testing/env"
import { graphReader } from "../../lib/graph/verify/snapshot"
import { formatVerifyReport, verifyGraphAgainstPostgres } from "../../lib/graph/verify/verify"

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const target = argument("target") ?? "local"
  if (target !== "env") pointGraphAtLocalStack()
  const pgUrl = argument("pg") ?? process.env.GRAPH_VERIFY_PG_URL ?? LOCAL_STACK.pgUrl
  const users = argument("users")
  const userIds = users
    ? users
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : undefined
  if (process.argv.includes("--users") && (!userIds || userIds.length === 0 || users?.startsWith("--"))) {
    throw new Error("--users needs a comma-separated list of user ids.")
  }
  const concurrency = Number(argument("concurrency") ?? 4)
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency needs a positive integer.")
  // UTC so Postgres prints timestamps the way the graph side does.
  const pool = new pg.Pool({ connectionString: pgUrl, max: concurrency * 4, options: "-c TimeZone=UTC" })
  let lastReported = 0
  try {
    const report = await verifyGraphAgainstPostgres({
      pg: pool,
      read: graphReader(getGraphDriver(), getGraphDatabase()),
      userIds,
      concurrency,
      progress: (checked, total) => {
        if (checked === total || checked - lastReported >= 200) {
          lastReported = checked
          console.log(`users compared ${checked}/${total}`)
        }
      },
    })
    console.log(`Verifying the ${target === "env" ? "configured" : "local"} Neo4j against Postgres:`)
    formatVerifyReport(report, { showUserIds: process.argv.includes("--show-ids") }).forEach((line) =>
      console.log(line)
    )
    if (!report.ok) process.exitCode = 1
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
