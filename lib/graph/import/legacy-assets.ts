import type { Pool } from "pg"

/**
 * Register legacy photos and avatars in the media registry before the import
 * (docs/neo4j-cutover.md), so every image the graph will reference has an
 * `asset_id` and the garbage collector can decide on it.
 *
 * The SQL batch function `media_backfill_legacy_assets` re-reads candidates
 * ordered by id without a cursor, so more than one batch of permanent failures
 * makes it return the same failures forever. This walks the candidates with a
 * keyset cursor instead, calling `media_register_legacy_photo(id)` and
 * `media_register_legacy_avatar(owner)` once per row, and carries on past
 * failures. Each call is its own statement, so one failure rolls back only
 * itself.
 */
export interface LegacyBackfillOptions {
  pg: Pool
  /** Candidates read per page. */
  batchSize?: number
  /** Only these owners (tests on the shared stack). Omit for every owner. */
  ownerIds?: readonly string[]
  log?: (message: string) => void
}

export interface LegacyBackfillCounts {
  photosScanned: number
  photosRegistered: number
  avatarsScanned: number
  avatarsRegistered: number
  /** Failures by kind and error code, e.g. `photo:invalid_input`. */
  failures: Record<string, number>
}

type Envelope = { ok?: boolean; error?: { code?: string } } | null

async function call(db: Pool, sql: string, id: string): Promise<{ ok: true } | { ok: false; code: string }> {
  try {
    const result = await db.query(sql, [id])
    const envelope = result.rows[0]?.r as Envelope
    if (envelope && envelope.ok === true) return { ok: true }
    return { ok: false, code: envelope?.error?.code ?? "invalid_input" }
  } catch (error) {
    const sqlState = (error as { code?: string }).code
    return { ok: false, code: `exception${sqlState ? ":" + sqlState : ""}` }
  }
}

async function walk(
  db: Pool,
  select: (scoped: boolean) => string,
  ownerIds: string[] | null,
  batchSize: number,
  visit: (id: string) => Promise<void>
): Promise<void> {
  let last: string | null = null
  for (;;) {
    const params: unknown[] = [last, batchSize]
    if (ownerIds) params.push(ownerIds)
    const result: { rows: { id: string }[] } = await db.query(select(ownerIds !== null), params)
    if (result.rows.length === 0) return
    for (const row of result.rows) await visit(row.id)
    last = result.rows[result.rows.length - 1].id
    if (result.rows.length < batchSize) return
  }
}

// Same candidate rules as media_backfill_legacy_assets (20260908180000_backfill_media_assets.sql).
const PHOTO_CANDIDATES = (scoped: boolean) =>
  `SELECT p.id::text AS id FROM public.photos p ${scoped ? "JOIN public.items i ON i.id = p.item_id" : ""}
   WHERE p.asset_id IS NULL
     AND (nullif(btrim(coalesce(p.storage_path, '')), '') IS NOT NULL OR p.url LIKE '%/storage/v1/object/%')
     AND ($1::uuid IS NULL OR p.id > $1::uuid)
     ${scoped ? "AND i.user_id = ANY($3::uuid[])" : ""}
   ORDER BY p.id LIMIT $2`

const AVATAR_CANDIDATES = (scoped: boolean) =>
  `SELECT u.id::text AS id FROM public.users u
   LEFT JOIN public.public_profiles pr ON pr.user_id = u.id
   WHERE pr.avatar_asset_id IS NULL
     AND u.avatar_url IS NOT NULL
     AND u.avatar_url LIKE '%/storage/v1/object/%/avatars/%'
     AND ($1::uuid IS NULL OR u.id > $1::uuid)
     ${scoped ? "AND u.id = ANY($3::uuid[])" : ""}
   ORDER BY u.id LIMIT $2`

export async function backfillLegacyAssets(options: LegacyBackfillOptions): Promise<LegacyBackfillCounts> {
  const db = options.pg
  const batchSize = Math.max(1, options.batchSize ?? 200)
  const ownerIds = options.ownerIds ? Array.from(options.ownerIds) : null
  const log = options.log ?? (() => {})
  const counts: LegacyBackfillCounts = {
    photosScanned: 0,
    photosRegistered: 0,
    avatarsScanned: 0,
    avatarsRegistered: 0,
    failures: {},
  }
  const fail = (kind: string, code: string) => {
    const key = `${kind}:${code}`
    counts.failures[key] = (counts.failures[key] ?? 0) + 1
  }
  if (ownerIds && ownerIds.length === 0) return counts

  await walk(db, PHOTO_CANDIDATES, ownerIds, batchSize, async (id) => {
    counts.photosScanned++
    const outcome = await call(db, "SELECT public.media_register_legacy_photo($1::uuid) AS r", id)
    if (outcome.ok) counts.photosRegistered++
    else fail("photo", outcome.code)
    if (counts.photosScanned % 1000 === 0)
      log(`photos scanned ${counts.photosScanned}, registered ${counts.photosRegistered}`)
  })
  log(`photos scanned ${counts.photosScanned}, registered ${counts.photosRegistered}`)

  await walk(db, AVATAR_CANDIDATES, ownerIds, batchSize, async (id) => {
    counts.avatarsScanned++
    const outcome = await call(db, "SELECT public.media_register_legacy_avatar($1::uuid) AS r", id)
    if (outcome.ok) counts.avatarsRegistered++
    else fail("avatar", outcome.code)
  })
  log(`avatars scanned ${counts.avatarsScanned}, registered ${counts.avatarsRegistered}`)
  return counts
}
