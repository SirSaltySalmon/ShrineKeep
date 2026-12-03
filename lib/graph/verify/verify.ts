import { createHash } from "node:crypto"
import neo4j from "neo4j-driver"
import type { Pool } from "pg"
import {
  snapshotGraphCollection,
  snapshotGraphSocial,
  snapshotPostgresCollection,
  snapshotPostgresSocial,
  type GraphReader,
} from "./snapshot"

/**
 * Compare a Postgres database with a Neo4j graph after an import
 * (`npm run graph:verify`, docs/neo4j-cutover.md):
 *
 * 1. counts per table and the matching label or relationship type;
 * 2. a content hash per user of everything they own plus the social rows that
 *    touch them, compared section by section;
 * 3. informational counts: graph photos whose `storage_path` sits under their
 *    owner's folder but have no `asset_id` (the GC can then only find them by
 *    path), and stored objects with no `media_assets` row.
 *
 * The report holds counts, section names and user ids only, never row
 * contents. With `userIds` everything is scoped to those users (how the tests
 * run it on the shared local stack); without, it covers every user.
 */
export interface VerifyOptions {
  pg: Pool
  read: GraphReader
  userIds?: readonly string[]
  /** Users hashed at once. */
  concurrency?: number
  /** Called after each batch of users with how many were checked. */
  progress?: (checked: number, total: number) => void
}

export interface CountRow {
  name: string
  postgres: number
  graph: number
}

export interface UserMismatch {
  userId: string
  /** Sections whose content differs (`user`, `boxes`, `items`, `friendships`, ...), or `missing_in_graph` / `missing_in_postgres`. */
  sections: string[]
}

export interface VerifyReport {
  ok: boolean
  counts: CountRow[]
  usersChecked: number
  userMismatches: UserMismatch[]
  /** User nodes that have no `public.users` row (unscoped runs only). */
  graphUsersNotInPostgres: number
  info: {
    graphPhotosWithPathButNoAsset: number
    postgresPhotosWithPathButNoAsset: number
    /** Null when the database has no `storage.objects` table. */
    storageObjectsWithoutRegistryRow: number | null
  }
}

function num(value: unknown): number {
  if (neo4j.isInt(value)) return (value as { toNumber(): number }).toNumber()
  return Number(value ?? 0)
}

/** JSON with object keys sorted, so equal content hashes equally whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (neo4j.isInt(value)) return (value as { toString(): string }).toString()
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export function contentHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex")
}

interface CountSpec {
  name: string
  /** `$1` is the uuid[] of scoped users when scoped. */
  sql: (scoped: boolean) => string
  /** `$ids` is the list of scoped users when scoped. */
  cypher: (scoped: boolean) => string
}

const COUNTS: CountSpec[] = [
  {
    name: "users / User",
    sql: (s) => `SELECT count(*) FROM public.users u ${s ? "WHERE u.id = ANY($1::uuid[])" : ""}`,
    cypher: (s) => `MATCH (u:User) ${s ? "WHERE u.id IN $ids" : ""} RETURN count(u) AS n`,
  },
  {
    name: "boxes / Box",
    sql: (s) => `SELECT count(*) FROM public.boxes b ${s ? "WHERE b.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(b:Box) WHERE u.id IN $ids RETURN count(b) AS n"
        : "MATCH (b:Box) RETURN count(b) AS n",
  },
  {
    name: "items / Item",
    sql: (s) => `SELECT count(*) FROM public.items i ${s ? "WHERE i.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(i:Item) WHERE u.id IN $ids RETURN count(i) AS n"
        : "MATCH (i:Item) RETURN count(i) AS n",
  },
  {
    name: "tags / Tag",
    sql: (s) => `SELECT count(*) FROM public.tags t ${s ? "WHERE t.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(t:Tag) WHERE u.id IN $ids RETURN count(t) AS n"
        : "MATCH (t:Tag) RETURN count(t) AS n",
  },
  {
    name: "item_tags / TAGGED",
    sql: (s) =>
      `SELECT count(*) FROM public.item_tags it JOIN public.items i ON i.id = it.item_id ${s ? "WHERE i.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(:Item)-[r:TAGGED]->(:Tag) WHERE u.id IN $ids RETURN count(r) AS n"
        : "MATCH (:Item)-[r:TAGGED]->(:Tag) RETURN count(r) AS n",
  },
  {
    name: "photos / Photo",
    sql: (s) =>
      `SELECT count(*) FROM public.photos p JOIN public.items i ON i.id = p.item_id ${s ? "WHERE i.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo) WHERE u.id IN $ids RETURN count(p) AS n"
        : "MATCH (p:Photo) RETURN count(p) AS n",
  },
  {
    name: "value_history / ValuePoint",
    sql: (s) =>
      `SELECT count(*) FROM public.value_history v JOIN public.items i ON i.id = v.item_id ${s ? "WHERE i.user_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (u:User)-[:OWNS]->(:Item)-[:HAS_VALUE]->(v:ValuePoint) WHERE u.id IN $ids RETURN count(v) AS n"
        : "MATCH (v:ValuePoint) RETURN count(v) AS n",
  },
  {
    name: "social_friendships accepted / FRIENDS_WITH",
    sql: (s) =>
      `SELECT count(*) FROM public.social_friendships f WHERE f.status = 'accepted' ${s ? "AND (f.user_low = ANY($1::uuid[]) OR f.user_high = ANY($1::uuid[]))" : ""}`,
    cypher: (s) =>
      `MATCH (a:User)-[r:FRIENDS_WITH]->(b:User) ${s ? "WHERE a.id IN $ids OR b.id IN $ids" : ""} RETURN count(r) AS n`,
  },
  {
    name: "social_friendships pending / REQUESTED",
    sql: (s) =>
      `SELECT count(*) FROM public.social_friendships f WHERE f.status = 'pending' ${s ? "AND (f.user_low = ANY($1::uuid[]) OR f.user_high = ANY($1::uuid[]))" : ""}`,
    cypher: (s) =>
      `MATCH (a:User)-[r:REQUESTED]->(b:User) ${s ? "WHERE a.id IN $ids OR b.id IN $ids" : ""} RETURN count(r) AS n`,
  },
  {
    name: "user_blocks / BLOCKS",
    sql: (s) =>
      `SELECT count(*) FROM public.user_blocks k ${s ? "WHERE k.blocker_id = ANY($1::uuid[]) OR k.blocked_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      `MATCH (a:User)-[r:BLOCKS]->(b:User) ${s ? "WHERE a.id IN $ids OR b.id IN $ids" : ""} RETURN count(r) AS n`,
  },
  {
    name: "social_notifications / Notification",
    sql: (s) =>
      `SELECT count(*) FROM public.social_notifications n ${s ? "WHERE n.recipient_id = ANY($1::uuid[]) OR n.actor_id = ANY($1::uuid[])" : ""}`,
    cypher: (s) =>
      s
        ? "MATCH (n:Notification) WHERE n.recipient_id IN $ids OR n.actor_id IN $ids RETURN count(n) AS n"
        : "MATCH (n:Notification) RETURN count(n) AS n",
  },
]

/** Postgres owner-prefixed path without an asset: `storage_path` starts with `<owner id>/`. */
const PG_PATH_NO_ASSET = (s: boolean) =>
  `SELECT count(*) FROM public.photos p JOIN public.items i ON i.id = p.item_id
   WHERE p.asset_id IS NULL AND p.storage_path LIKE i.user_id::text || '/%' ${s ? "AND i.user_id = ANY($1::uuid[])" : ""}`

const GRAPH_PATH_NO_ASSET = (s: boolean) =>
  `MATCH (u:User)-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo)
   WHERE p.asset_id IS NULL AND p.storage_path STARTS WITH u.id + '/' ${s ? "AND u.id IN $ids" : ""}
   RETURN count(p) AS n`

async function storageObjectsWithoutRegistryRow(db: Pool, ids: string[] | null): Promise<number | null> {
  const exists = await db.query("SELECT to_regclass('storage.objects') IS NOT NULL AS ok")
  if (!exists.rows[0].ok) return null
  // Object names start with the owner's id: `<owner>/...`.
  const result = await db.query(
    `SELECT count(*) FROM storage.objects o
     WHERE o.bucket_id IN ('item-photos', 'avatars')
       AND NOT EXISTS (SELECT 1 FROM public.media_assets a WHERE a.bucket = o.bucket_id AND a.object_path = o.name)
       ${ids ? "AND split_part(o.name, '/', 1) = ANY($1::text[])" : ""}`,
    ids ? [ids] : []
  )
  return num(result.rows[0].count)
}

async function allUserIds(db: Pool): Promise<string[]> {
  const ids: string[] = []
  let last: string | null = null
  for (;;) {
    const result: { rows: { id: string }[] } = await db.query(
      `SELECT id::text AS id FROM public.users ${last ? "WHERE id > $1::uuid" : ""} ORDER BY id LIMIT 5000`,
      last ? [last] : []
    )
    if (result.rows.length === 0) return ids
    result.rows.forEach((row) => ids.push(row.id))
    last = result.rows[result.rows.length - 1].id
  }
}

/** Which sections of one user's data differ between the stores; empty when equal. */
export async function compareUser(db: Pool, read: GraphReader, userId: string): Promise<string[]> {
  const [pgCollection, graphCollection, pgSocial, graphSocial] = await Promise.all([
    snapshotPostgresCollection(db, userId),
    snapshotGraphCollection(read, userId),
    snapshotPostgresSocial(db, userId),
    snapshotGraphSocial(read, userId),
  ])
  const inPostgres = pgCollection.user !== undefined
  const inGraph = graphCollection.user.id !== null
  if (!inPostgres) return inGraph ? ["missing_in_postgres"] : []
  if (!inGraph) return ["missing_in_graph"]
  const sections: string[] = []
  const pgSections: Record<string, unknown> = { ...pgCollection, ...pgSocial }
  const graphSections: Record<string, unknown> = { ...graphCollection, ...graphSocial }
  Object.keys(pgSections).forEach((section) => {
    if (contentHash(pgSections[section]) !== contentHash(graphSections[section])) sections.push(section)
  })
  return sections
}

export async function verifyGraphAgainstPostgres(options: VerifyOptions): Promise<VerifyReport> {
  const { pg: db, read } = options
  const scoped = options.userIds !== undefined
  const ids = scoped ? Array.from(options.userIds as readonly string[]) : null
  const sqlParams = ids ? [ids] : []
  const cypherParams = ids ? { ids } : {}

  // Postgres prints timestamptz in the session time zone; the graph side always prints UTC.
  // A pool in another zone would make every user differ, so refuse it instead.
  const zone = await db.query("SELECT current_setting('TimeZone') AS zone")
  const zoneName = String(zone.rows[0].zone)
  if (!/^(UTC|Etc\/UTC|GMT|Etc\/GMT|UCT|Zulu)$/i.test(zoneName)) {
    throw new Error(`verify needs a UTC Postgres session (got ${zoneName}); connect with options "-c TimeZone=UTC".`)
  }

  const counts: CountRow[] = []
  for (const spec of COUNTS) {
    const [sqlResult, graphRows] = await Promise.all([
      db.query(spec.sql(scoped), sqlParams),
      read(spec.cypher(scoped), cypherParams),
    ])
    counts.push({ name: spec.name, postgres: num(sqlResult.rows[0].count), graph: num(graphRows[0]?.n) })
  }

  const targets = ids ?? (await allUserIds(db))
  const concurrency = Math.max(1, options.concurrency ?? 4)
  const userMismatches: UserMismatch[] = []
  for (let start = 0; start < targets.length; start += concurrency) {
    const batch = targets.slice(start, start + concurrency)
    const results = await Promise.all(batch.map((userId) => compareUser(db, read, userId)))
    results.forEach((sections, index) => {
      if (sections.length > 0) userMismatches.push({ userId: batch[index], sections })
    })
    options.progress?.(Math.min(start + concurrency, targets.length), targets.length)
  }

  let graphUsersNotInPostgres = 0
  if (!scoped) {
    const graphUsers = await read("MATCH (u:User) RETURN u.id AS id")
    const known = new Set(targets)
    graphUsers.forEach((row) => {
      if (!known.has(String(row.id))) graphUsersNotInPostgres++
    })
  }

  const [pgPathRows, graphPathRows, orphanObjects] = await Promise.all([
    db.query(PG_PATH_NO_ASSET(scoped), sqlParams),
    read(GRAPH_PATH_NO_ASSET(scoped), cypherParams),
    storageObjectsWithoutRegistryRow(db, ids),
  ])

  const ok =
    counts.every((row) => row.postgres === row.graph) && userMismatches.length === 0 && graphUsersNotInPostgres === 0
  return {
    ok,
    counts,
    usersChecked: targets.length,
    userMismatches,
    graphUsersNotInPostgres,
    info: {
      graphPhotosWithPathButNoAsset: num(graphPathRows[0]?.n),
      postgresPhotosWithPathButNoAsset: num(pgPathRows.rows[0].count),
      storageObjectsWithoutRegistryRow: orphanObjects,
    },
  }
}

/** The report as lines of text: counts and section names only. User ids only when asked. */
export function formatVerifyReport(report: VerifyReport, options: { showUserIds?: boolean } = {}): string[] {
  const lines: string[] = []
  lines.push("table / graph | postgres | graph | ")
  report.counts.forEach((row) => {
    lines.push(`${row.name} | ${row.postgres} | ${row.graph} | ${row.postgres === row.graph ? "ok" : "MISMATCH"}`)
  })
  lines.push(`users checked: ${report.usersChecked}, with differing content: ${report.userMismatches.length}`)
  if (report.userMismatches.length > 0) {
    const bySection: Record<string, number> = {}
    report.userMismatches.forEach((mismatch) =>
      mismatch.sections.forEach((section) => (bySection[section] = (bySection[section] ?? 0) + 1))
    )
    Object.keys(bySection)
      .sort()
      .forEach((section) => lines.push(`  ${section}: ${bySection[section]} user(s)`))
    if (options.showUserIds) {
      report.userMismatches
        .slice(0, 50)
        .forEach((mismatch) => lines.push(`  ${mismatch.userId}: ${mismatch.sections.join(", ")}`))
    }
  }
  lines.push(`graph users with no Postgres row: ${report.graphUsersNotInPostgres}`)
  lines.push(
    `info: photos with an owner path but no asset_id: postgres ${report.info.postgresPhotosWithPathButNoAsset}, graph ${report.info.graphPhotosWithPathButNoAsset}`
  )
  lines.push(
    `info: stored objects with no media_assets row: ${
      report.info.storageObjectsWithoutRegistryRow === null
        ? "n/a (no storage.objects)"
        : report.info.storageObjectsWithoutRegistryRow
    }`
  )
  lines.push(report.ok ? "VERIFY OK" : "VERIFY FAILED")
  return lines
}
