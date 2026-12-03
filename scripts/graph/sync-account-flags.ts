/**
 * Push account flags from Postgres `public.users` onto the users' Neo4j `User`
 * nodes, after a manual SQL edit (for example extending a sandbox, disabling
 * or re-enabling an account's public pages, changing a grandfathered cap).
 * The app copies these columns to the node only when it creates the node, so
 * a later SQL edit is invisible to the graph until this runs.
 *
 * Fields: `is_sandbox`, `sandbox_expires_at`, `public_access_disabled_at`,
 * `grandfathered_item_count`. Nothing else is touched, no node is created,
 * and the owner's `sharing_revision` is bumped only when a value changed (so
 * cached public pages notice).
 *
 *   npx tsx scripts/graph/sync-account-flags.ts --users <id>,<id>
 *       local Postgres -> local Neo4j (the Docker stack)
 *   node --env-file=.env.local --import tsx scripts/graph/sync-account-flags.ts --target env --pg <url> --users <id>,<id>
 *       the given Postgres -> the instance in NEO4J_* (Aura)
 *
 * `--pg` defaults to `GRAPH_IMPORT_PG_URL`, then the local stack. Prints
 * counts and ids only, never credentials or row contents.
 */
import pg from "pg"
import { closeGraphDriver } from "../../lib/graph/driver"
import { LOCK_OWNER, writeRows } from "../../lib/graph/tx"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../../lib/graph/testing/env"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SyncAccountFlagsResult {
  /** Nodes whose flags differed and were rewritten. */
  updated: string[]
  /** Nodes already matching Postgres. */
  unchanged: string[]
  /** Ids with no `public.users` row. */
  missingInPostgres: string[]
  /** Ids with a `public.users` row but no `User` node (left alone: the app creates it on first use). */
  missingInGraph: string[]
}

type FlagsRow = {
  id: string
  is_sandbox: boolean | null
  sandbox_expires_at: Date | string | null
  public_access_disabled_at: Date | string | null
  grandfathered_item_count: number | null
}

function iso(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null
  // Postgres text keeps microseconds; a JS Date would cut them to milliseconds.
  return value instanceof Date ? value.toISOString() : value
}

/** Null-safe equality for one node property against its new value. */
function same(property: string, parameter: string): string {
  return `((owner.${property} IS NULL AND ${parameter} IS NULL) OR coalesce(owner.${property} = ${parameter}, false))`
}

const SYNC = `${LOCK_OWNER}
WITH owner,
  datetime($sandbox_expires_at) AS sandboxExpiresAt,
  datetime($public_access_disabled_at) AS publicAccessDisabledAt,
  toInteger($grandfathered_item_count) AS grandfathered
WITH owner, sandboxExpiresAt, publicAccessDisabledAt, grandfathered,
  NOT (coalesce(owner.is_sandbox, false) = $is_sandbox
    AND ${same("sandbox_expires_at", "sandboxExpiresAt")}
    AND ${same("public_access_disabled_at", "publicAccessDisabledAt")}
    AND ${same("grandfathered_item_count", "grandfathered")}) AS changed
SET owner.is_sandbox = $is_sandbox,
    owner.sandbox_expires_at = sandboxExpiresAt,
    owner.public_access_disabled_at = publicAccessDisabledAt,
    owner.grandfathered_item_count = grandfathered,
    owner.sharing_revision = CASE WHEN changed THEN coalesce(owner.sharing_revision, 0) + 1 ELSE owner.sharing_revision END
RETURN changed`

/** Copy the flags of `userIds` from Postgres to their graph nodes. One locked statement per user. */
export async function syncAccountFlags(pool: pg.Pool, userIds: string[]): Promise<SyncAccountFlagsResult> {
  const ids = Array.from(new Set(userIds.map((id) => id.trim().toLowerCase()).filter(Boolean)))
  const invalid = ids.filter((id) => !UUID.test(id))
  if (invalid.length > 0) throw new Error(`Not a user id: ${invalid.join(", ")}`)

  const { rows } = await pool.query<FlagsRow>(
    `SELECT id::text AS id, is_sandbox,
            to_json(sandbox_expires_at) #>> '{}' AS sandbox_expires_at,
            to_json(public_access_disabled_at) #>> '{}' AS public_access_disabled_at,
            grandfathered_item_count
       FROM public.users WHERE id = ANY($1::uuid[])`,
    [ids]
  )
  const byId = new Map<string, FlagsRow>()
  rows.forEach((row) => byId.set(row.id, row))

  const result: SyncAccountFlagsResult = { updated: [], unchanged: [], missingInPostgres: [], missingInGraph: [] }
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index]
    const row = byId.get(id)
    if (!row) {
      result.missingInPostgres.push(id)
      continue
    }
    const written = await writeRows(SYNC, {
      userId: id,
      is_sandbox: row.is_sandbox === true,
      sandbox_expires_at: iso(row.sandbox_expires_at),
      public_access_disabled_at: iso(row.public_access_disabled_at),
      grandfathered_item_count: row.grandfathered_item_count === null ? null : String(row.grandfathered_item_count),
    })
    if (written.length === 0) result.missingInGraph.push(id)
    else if (written[0].changed === true) result.updated.push(id)
    else result.unchanged.push(id)
  }
  return result
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const target = argument("target") ?? "local"
  if (target !== "env") pointGraphAtLocalStack()
  const users = argument("users")
  if (!users) throw new Error("Pass --users <id>,<id>")
  const pool = new pg.Pool({
    connectionString: argument("pg") ?? process.env.GRAPH_IMPORT_PG_URL ?? LOCAL_STACK.pgUrl,
    max: 2,
  })
  try {
    const result = await syncAccountFlags(pool, users.split(","))
    console.log(
      `Account flags synced to the ${target === "env" ? "configured" : "local"} Neo4j: ` +
        `${result.updated.length} updated, ${result.unchanged.length} unchanged, ` +
        `${result.missingInPostgres.length} not in Postgres, ${result.missingInGraph.length} without a node`
    )
    if (result.missingInPostgres.length > 0) console.log(`Not in Postgres: ${result.missingInPostgres.join(", ")}`)
    if (result.missingInGraph.length > 0) console.log(`No User node: ${result.missingInGraph.join(", ")}`)
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && /sync-account-flags\.[cm]?[jt]s$/.test(process.argv[1])) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    })
    .finally(() => closeGraphDriver())
}
