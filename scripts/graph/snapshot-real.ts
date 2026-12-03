/**
 * Put a copy of the production data into a separate local Postgres database,
 * `shrinekeep_real`, so the importer can copy it into Neo4j (local or Aura)
 * and the benchmark can run on real shapes. Never needs a service key.
 *
 * Step A (once, from the main checkout, where the Supabase CLI is linked):
 *
 *   npx supabase db dump --linked --data-only --use-copy --schema public -f bench/.data/real-public.sql
 *
 *   `--use-copy` makes the CLI write COPY blocks instead of INSERTs: faster to
 *   load, and step B can then check every table's row count against the
 *   dump. An INSERT dump still loads (psql stops at the first failing
 *   statement), but its counts are only printed, not checked.
 *
 *   `bench/.data/` is gitignored. The dump holds emails and private content:
 *   never commit it, print it or paste it anywhere.
 *
 * Step B (this script):
 *
 *   npx tsx scripts/graph/snapshot-real.ts [--dump bench/.data/real-public.sql]
 *
 *   1. drops and recreates the database `shrinekeep_real` in the local
 *      Postgres from bench/docker-compose.yml (the shared `shrinekeep`
 *      database is never touched);
 *   2. builds its schema with `bench/sql/apply.ts` (GRAPH_LOCAL_PG_URL pointed
 *      at it), then empties every public table, so rows a migration seeds
 *      cannot collide with the dump;
 *   3. loads the dump with triggers and FK checks off
 *      (`SET session_replication_role = replica`; the dump has no
 *      `auth.users` rows, which is fine in that mode).
 *
 *   The dump is piped through `psql` inside the Postgres container rather than
 *   parsed here: psql is the reference reader for pg_dump output, so INSERT
 *   and `COPY ... FROM stdin` blocks, quoting, escapes and `SET` lines all
 *   load exactly as pg_dump meant them. The script only drops the meta-lines
 *   that must not run here (`\connect`, which would switch databases, and
 *   `\restrict` / `\unrestrict`), counts the rows of each COPY block on the
 *   way through, and afterwards checks the loaded row counts against them.
 *   It prints table names and row counts only, never row contents (psql
 *   error details, which can quote values, are not echoed).
 *
 * Step C: the script prints the commands that copy `shrinekeep_real` into
 * Neo4j with the existing importer.
 *
 *   --stand-in   prove step B without the real dump: pg_dump the local
 *                synthetic `shrinekeep` database the way the Supabase CLI does
 *                (`pg_dump --data-only --schema public`), load that, compare,
 *                and delete the stand-in dump afterwards.
 *   --container  the Postgres container (default shrinekeep-graph-postgres-1).
 */
import { spawn, spawnSync } from "node:child_process"
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import pg from "pg"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

const LOCAL_SERVER = "postgres://postgres:shrinekeep-local@127.0.0.1:15432"
const TARGET_DATABASE = "shrinekeep_real"
const SOURCE_DATABASE = "shrinekeep"
const TARGET_URL = `${LOCAL_SERVER}/${TARGET_DATABASE}`

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const standIn = process.argv.includes("--stand-in")
const container = argument("container") ?? "shrinekeep-graph-postgres-1"

/** psql's message, without DETAIL/CONTEXT lines (they quote row values) and with quoted literals masked. */
function safeErrorText(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .filter((line) => /(ERROR|FATAL|error):/.test(line))
    .map((line) =>
      line.replace(/"[^"]*"/g, (quoted) => (/^"[a-z_][a-z0-9_.]*"$/.test(quoted) ? quoted : '"…"')).slice(0, 240)
    )
  return lines.length > 0 ? lines.slice(0, 5).join("\n") : "psql failed (no error line on stderr)"
}

async function recreateDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: `${LOCAL_SERVER}/postgres` })
  await admin.connect()
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TARGET_DATABASE} WITH (FORCE)`)
    await admin.query(`CREATE DATABASE ${TARGET_DATABASE}`)
  } finally {
    await admin.end()
  }
}

function buildSchema(): void {
  const result = spawnSync(process.execPath, ["--import", "tsx", join("bench", "sql", "apply.ts")], {
    cwd: repoRoot,
    env: { ...process.env, GRAPH_LOCAL_PG_URL: TARGET_URL },
    encoding: "utf8",
  })
  if (result.status !== 0)
    throw new Error(`bench/sql/apply.ts failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`)
  console.log(`Schema: ${result.stdout.trim()}`)
}

async function publicTables(client: pg.Client): Promise<string[]> {
  const result = await client.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
  )
  return result.rows.map((row) => row.name)
}

async function emptyPublicTables(): Promise<void> {
  const client = new pg.Client({ connectionString: TARGET_URL })
  await client.connect()
  try {
    const tables = await publicTables(client)
    if (tables.length > 0)
      await client.query(`TRUNCATE ${tables.map((table) => `public."${table}"`).join(", ")} CASCADE`)
  } finally {
    await client.end()
  }
}

/** Table name from `COPY public.items (...) FROM stdin;`, unquoted. */
function copyTarget(line: string): string | null {
  const match = /^COPY\s+(?:"?public"?\.)?"?([A-Za-z0-9_]+)"?\s*(?:\(|FROM)/.exec(line)
  return match ? match[1] : null
}

/**
 * Stream the dump into psql inside the container. Returns the rows each COPY
 * block carried (empty when the dump uses INSERT statements).
 */
async function loadDump(dumpPath: string): Promise<Map<string, number>> {
  const copied = new Map<string, number>()
  const psql = spawn(
    "docker",
    ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", TARGET_DATABASE],
    { stdio: ["pipe", "ignore", "pipe"] }
  )
  let stderr = ""
  psql.stderr.setEncoding("utf8")
  psql.stderr.on("data", (chunk: string) => {
    if (stderr.length < 64_000) stderr += chunk
  })
  const exited = new Promise<number>((resolveExit, rejectExit) => {
    psql.on("error", rejectExit)
    psql.on("close", (code) => resolveExit(code ?? 1))
  })
  // psql stops at the first error (ON_ERROR_STOP); its stdin then breaks and never drains again.
  let stdinBroken = false
  const pendingDrains: (() => void)[] = []
  const resumeWriters = () => pendingDrains.splice(0).forEach((resume) => resume())
  const breakStdin = () => {
    stdinBroken = true
    resumeWriters()
  }
  psql.stdin.on("error", breakStdin)
  psql.stdin.on("close", breakStdin)
  psql.on("close", breakStdin)
  psql.stdin.on("drain", resumeWriters)
  const write = (text: string) =>
    new Promise<void>((resolveWrite) => {
      if (stdinBroken || psql.stdin.write(text)) return resolveWrite()
      pendingDrains.push(resolveWrite)
    })

  // Triggers and FK checks off for this session; the dump may set it again, which is harmless.
  await write("SET session_replication_role = replica;\n")
  const lines = createInterface({ input: createReadStream(dumpPath, { encoding: "utf8" }), crlfDelay: Infinity })
  let copyTable: string | null = null
  let dropped = 0
  for await (const line of lines) {
    if (stdinBroken) break
    if (copyTable !== null) {
      if (line === "\\.") copyTable = null
      else copied.set(copyTable, (copied.get(copyTable) ?? 0) + 1)
      await write(line + "\n")
      continue
    }
    if (/^\\(connect|c|restrict|unrestrict)(\s|$)/.test(line)) {
      dropped++
      continue
    }
    const target = copyTarget(line)
    if (target !== null && /FROM\s+stdin;\s*$/i.test(line)) {
      copyTable = target
      if (!copied.has(target)) copied.set(target, 0)
    }
    await write(line + "\n")
  }
  psql.stdin.end()
  const code = await exited
  if (code !== 0) throw new Error(`Loading the dump failed:\n${safeErrorText(stderr)}`)
  if (dropped > 0) console.log(`Dropped ${dropped} psql meta-line(s) (\\connect / \\restrict).`)
  return copied
}

async function loadedCounts(databaseUrl: string): Promise<Map<string, number>> {
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const counts = new Map<string, number>()
    for (const table of await publicTables(client)) {
      const result = await client.query<{ n: string }>(`SELECT count(*) AS n FROM public."${table}"`)
      counts.set(table, Number(result.rows[0].n))
    }
    return counts
  } finally {
    await client.end()
  }
}

/** `pg_dump --data-only --schema public` of the local synthetic database: what `supabase db dump --data-only` wraps. */
function writeStandInDump(dumpPath: string): void {
  // Streamed straight to the file, which the load below then reads exactly as it reads a real dump.
  const fd = openSync(dumpPath, "w")
  let result
  try {
    result = spawnSync(
      "docker",
      [
        "exec",
        container,
        "pg_dump",
        "-U",
        "postgres",
        "-d",
        SOURCE_DATABASE,
        "--data-only",
        "--schema",
        "public",
        "--no-owner",
        "--no-privileges",
      ],
      { stdio: ["ignore", fd, "pipe"], encoding: "utf8" }
    )
  } finally {
    closeSync(fd)
  }
  if (result.status !== 0) throw new Error(`pg_dump failed: ${safeErrorText(String(result.stderr ?? ""))}`)
}

async function main() {
  const dataDir = join(repoRoot, "bench", ".data")
  mkdirSync(dataDir, { recursive: true })
  const dumpPath = standIn
    ? join(dataDir, "stand-in-public.sql")
    : resolve(argument("dump") ?? join(dataDir, "real-public.sql"))
  try {
    if (standIn) {
      console.log(
        `Stand-in: dumping the local "${SOURCE_DATABASE}" public data with pg_dump --data-only --schema public …`
      )
      writeStandInDump(dumpPath)
    }
    if (!existsSync(dumpPath)) {
      throw new Error(
        `No dump at ${relative(repoRoot, dumpPath)}. Run step A first:\n  npx supabase db dump --linked --data-only --use-copy --schema public -f bench/.data/real-public.sql`
      )
    }
    console.log(`Dump: ${relative(repoRoot, dumpPath)} (${(statSync(dumpPath).size / 1024 / 1024).toFixed(1)} MB)`)

    console.log(`Recreating database "${TARGET_DATABASE}" …`)
    await recreateDatabase()
    buildSchema()
    await emptyPublicTables()

    console.log("Loading the dump with session_replication_role = replica …")
    const started = Date.now()
    const copied = await loadDump(dumpPath)
    console.log(`Loaded in ${((Date.now() - started) / 1000).toFixed(1)} s.`)

    const loaded = await loadedCounts(TARGET_URL)
    const source = standIn ? await loadedCounts(`${LOCAL_SERVER}/${SOURCE_DATABASE}`) : null
    const mismatches: string[] = []
    const header = source
      ? "table | rows in dump | rows loaded | rows in source now"
      : "table | rows in dump | rows loaded"
    console.log(`\n${header}`)
    const names = Array.from(new Set(Array.from(loaded.keys()).concat(Array.from(copied.keys())))).sort()
    names.forEach((table) => {
      const inDump = copied.get(table)
      const got = loaded.get(table)
      const cells = [
        table,
        inDump === undefined ? (copied.size === 0 ? "(INSERT dump)" : "0") : String(inDump),
        got === undefined ? "MISSING" : String(got),
      ]
      if (source) cells.push(String(source.get(table) ?? "MISSING"))
      console.log(cells.join(" | "))
      if (got === undefined) mismatches.push(`${table}: in the dump but not in the local schema`)
      else if (copied.size > 0 && (inDump ?? 0) !== got)
        mismatches.push(`${table}: dump has ${inDump ?? 0}, loaded ${got}`)
    })
    if (source) {
      // The shared source keeps changing under other workers; pg_dump's snapshot is the reference, so this is informational.
      const drift = names.filter((table) => source.get(table) !== copied.get(table) && copied.has(table))
      if (drift.length > 0)
        console.log(
          `\n(Source tables that changed since the dump snapshot, expected while other benchmarks run: ${drift.join(", ")})`
        )
    }
    if (mismatches.length > 0) throw new Error(`Row counts do not match:\n  ${mismatches.join("\n  ")}`)
    if (copied.size > 0) console.log(`\nEvery table matches the dump (${names.length} tables).`)
    else
      console.log(
        "\nThe dump uses INSERT statements, so the counts above are not checked against it. Re-dump with --use-copy for a checked load."
      )

    console.log(`
Next: copy "${TARGET_DATABASE}" into Neo4j with the existing importer.

  Local Neo4j:
    npm run graph:import -- --pg ${TARGET_URL}

  Aura (from the main checkout, credentials from .env.local):
    node --env-file=.env.local --import tsx scripts/graph/import.ts --target env --pg ${TARGET_URL}

A full import needs an empty graph (add --wipe-all to delete every node first) and is
refused on a graph that carries the cutover marker. Importing a user replaces that user's
graph; add --users <id>,<id> to limit it. Then check it: npm run graph:verify -- --pg ${TARGET_URL}`)
  } finally {
    if (standIn && existsSync(dumpPath)) {
      rmSync(dumpPath)
      console.log("Stand-in dump deleted.")
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
