/**
 * Build the local Postgres the way the hosted database is built:
 * platform stand-ins, `supabase/schema.sql`, the migrations in the order
 * `supabase/tests/run-native.ps1` applies them, then `supabase/indexes.sql`.
 *
 *   npm run bench:schema            apply if not already applied
 *   npm run bench:schema -- --reset drop and rebuild the public/auth schemas first
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { LOCAL_STACK } from "../../lib/graph/testing/env"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const reset = process.argv.includes("--reset")

/** The baseline and migration files, in the order the native test runner applies them. */
function schemaFilesInRunnerOrder(): string[] {
  const runner = readFileSync(join(repoRoot, "supabase/tests/run-native.ps1"), "utf8")
  const files = Array.from(runner.matchAll(/'(supabase\/(?:schema\.sql|migrations\/[^']+\.sql))'/g), (m) => m[1])
  if (files[0] !== "supabase/schema.sql" || files.length < 20) {
    throw new Error("Could not read the migration order from supabase/tests/run-native.ps1")
  }
  return files
}

async function main() {
  const client = new pg.Client({ connectionString: LOCAL_STACK.pgUrl })
  await client.connect()
  try {
    if (reset) {
      await client.query(
        "DROP SCHEMA IF EXISTS public, auth, storage, extensions, sharing_private, bench_meta CASCADE; CREATE SCHEMA public;"
      )
    }
    const applied = await client.query("SELECT to_regclass('bench_meta.applied') IS NOT NULL AS done")
    if (applied.rows[0].done) {
      console.log("Schema already applied. Use --reset to rebuild.")
      return
    }
    const files = ["bench/sql/platform.sql", ...schemaFilesInRunnerOrder(), "supabase/indexes.sql"]
    for (const file of files) {
      try {
        await client.query(readFileSync(join(repoRoot, file), "utf8"))
      } catch (error) {
        throw new Error(`${file}: ${(error as Error).message}`)
      }
    }
    await client.query(
      "CREATE SCHEMA bench_meta; CREATE TABLE bench_meta.applied AS SELECT now() AS applied_at, $$" +
        files.length +
        "$$::int AS files;"
    )
    await client.query("NOTIFY pgrst, 'reload schema'")
    console.log(`Applied ${files.length} files.`)
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
