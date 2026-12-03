/**
 * Register every legacy photo and avatar in the media registry, so each image
 * has a `media_assets` row before the graph import (docs/neo4j-cutover.md).
 *
 *   npm run graph:backfill-assets                          the local Postgres
 *   npm run graph:backfill-assets -- --pg <url>            another Postgres (or GRAPH_BACKFILL_PG_URL)
 *
 *   --users <id>,<id>   only these owners
 *   --batch <n>         candidates read per page (default 200)
 *
 * Keyset over ids, one `media_register_legacy_photo` / `media_register_legacy_avatar`
 * call per row, continuing past failures (lib/graph/import/legacy-assets.ts).
 * Prints counts and error codes only. Exits 1 when any row failed, after
 * finishing the whole pass. Safe to re-run: registered rows are skipped.
 */
import pg from "pg"
import { backfillLegacyAssets } from "../../lib/graph/import/legacy-assets"
import { LOCAL_STACK } from "../../lib/graph/testing/env"

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const pgUrl = argument("pg") ?? process.env.GRAPH_BACKFILL_PG_URL ?? LOCAL_STACK.pgUrl
  const users = argument("users")
  const ownerIds = users
    ? users
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : undefined
  if (process.argv.includes("--users") && (!ownerIds || ownerIds.length === 0 || users?.startsWith("--"))) {
    throw new Error("--users needs a comma-separated list of user ids.")
  }
  const batchSize = Number(argument("batch") ?? 200)
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("--batch needs a positive integer.")
  const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
  try {
    const counts = await backfillLegacyAssets({
      pg: pool,
      batchSize,
      ownerIds,
      log: (message) => console.log(message),
    })
    console.log(
      `Photos: ${counts.photosRegistered} registered of ${counts.photosScanned} scanned. ` +
        `Avatars: ${counts.avatarsRegistered} registered of ${counts.avatarsScanned} scanned.`
    )
    const failureKeys = Object.keys(counts.failures).sort()
    if (failureKeys.length === 0) {
      console.log("No failures.")
    } else {
      console.log("Failures by kind and code:")
      failureKeys.forEach((key) => console.log(`  ${key}: ${counts.failures[key]}`))
      process.exitCode = 1
    }
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
