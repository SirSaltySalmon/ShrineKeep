import type { Driver } from "neo4j-driver"
import type { Pool } from "pg"

/**
 * Copy users and everything they own from Postgres into Neo4j, following
 * docs/neo4j-graph-model.md. One code path for the parity tests, the synthetic
 * benchmark data and the real-data copy to Aura.
 *
 * Importing a user replaces that user's graph: their owned nodes are removed
 * first, then recreated from Postgres. Emails are never copied.
 */
export interface ImportOptions {
  pg: Pool
  driver: Driver
  database: string
  /** Users to import. Omit for every user in `public.users`. */
  userIds?: readonly string[]
  /** Rows per Postgres page and per Cypher batch. */
  batchSize?: number
  log?: (message: string) => void
}

export interface ImportCounts {
  users: number
  boxes: number
  tags: number
  items: number
  itemTags: number
  photos: number
  valuePoints: number
  friendships: number
  blocks: number
  notifications: number
}

type Row = Record<string, unknown>

/** Every row of `sql` (which must select one jsonb column `row`), in keyset pages over `keyColumns`. */
async function forEachPage(
  pool: Pool,
  sql: { select: string; from: string; where: string[]; keyColumns: string[]; params: unknown[] },
  batchSize: number,
  handle: (rows: Row[]) => Promise<void>
): Promise<number> {
  let total = 0
  let lastKey: unknown[] | null = null
  for (;;) {
    const params = sql.params.slice()
    const where = sql.where.slice()
    if (lastKey) {
      const placeholders = lastKey.map((value) => {
        params.push(value)
        return `$${params.length}::uuid`
      })
      where.push(`(${sql.keyColumns.join(", ")}) > (${placeholders.join(", ")})`)
    }
    params.push(batchSize)
    const text =
      `SELECT ${sql.select} AS row, ${sql.keyColumns.map((column, index) => `${column}::text AS k${index}`).join(", ")} ` +
      `FROM ${sql.from} ${where.length ? "WHERE " + where.join(" AND ") : ""} ` +
      `ORDER BY ${sql.keyColumns.join(", ")} LIMIT $${params.length}`
    const result = await pool.query(text, params)
    if (result.rows.length === 0) break
    await handle(result.rows.map((entry) => entry.row as Row))
    total += result.rows.length
    const last = result.rows[result.rows.length - 1]
    lastKey = sql.keyColumns.map((_, index) => last[`k${index}`])
    if (result.rows.length < batchSize) break
  }
  return total
}

/**
 * Remove what the given users own (boxes, items with their photos and value
 * points, tags), their notifications and their social relationships. The
 * `User` nodes are kept unless `removeUserNodes` is set.
 */
export async function wipeGraphUsers(
  driver: Driver,
  database: string,
  userIds: readonly string[],
  options: { removeUserNodes?: boolean } = {}
): Promise<void> {
  if (userIds.length === 0) return
  const ids = Array.from(userIds)
  const run = (cypher: string) => driver.executeQuery(cypher, { ids }, { database })
  // Chunked so a large collection does not need one huge transaction.
  const drain = async (cypher: string) => {
    for (;;) {
      const result = await run(cypher)
      if ((result.records[0]?.get("removed") as number) === 0) break
    }
  }
  await drain(
    `MATCH (u:User)-[:OWNS]->(i:Item) WHERE u.id IN $ids
     WITH i LIMIT 5000
     OPTIONAL MATCH (i)-[:HAS_PHOTO|HAS_VALUE]->(child)
     DETACH DELETE child, i
     RETURN count(*) AS removed`
  )
  await drain(
    `MATCH (u:User)-[:OWNS]->(n) WHERE u.id IN $ids AND (n:Box OR n:Tag)
     WITH n LIMIT 10000
     DETACH DELETE n
     RETURN count(*) AS removed`
  )
  await run(`MATCH (n:Notification)-[:TO|FROM]->(u:User) WHERE u.id IN $ids DETACH DELETE n`)
  await run(`MATCH (u:User)-[r:FRIENDS_WITH|REQUESTED|BLOCKS]-(:User) WHERE u.id IN $ids DELETE r`)
  // Rate-limit windows and idempotency receipts the social handlers hang off the acting user.
  await run(`MATCH (u:User)-[:HAS_RATE_LIMIT|HAS_SOCIAL_RECEIPT]->(n) WHERE u.id IN $ids DETACH DELETE n`)
  if (options.removeUserNodes) {
    await run(`MATCH (u:User) WHERE u.id IN $ids DETACH DELETE u`)
  }
}

export async function importUsersFromPostgres(options: ImportOptions): Promise<ImportCounts> {
  const { pg, driver, database } = options
  const batchSize = options.batchSize ?? 5000
  const log = options.log ?? (() => {})
  const scoped = options.userIds !== undefined
  const ids = scoped ? Array.from(options.userIds as readonly string[]) : []
  if (scoped && ids.length === 0) {
    return {
      users: 0,
      boxes: 0,
      tags: 0,
      items: 0,
      itemTags: 0,
      photos: 0,
      valuePoints: 0,
      friendships: 0,
      blocks: 0,
      notifications: 0,
    }
  }
  const params: unknown[] = scoped ? [ids] : []
  const ownedBy = (column: string) => (scoped ? [`${column} = ANY($1::uuid[])`] : [])
  const write = async (cypher: string, rows: Row[]) => {
    if (rows.length > 0) await driver.executeQuery(cypher, { rows }, { database })
  }

  // Replace, never merge: stale nodes from an earlier import must not survive.
  if (scoped) {
    await wipeGraphUsers(driver, database, ids)
  } else {
    const all = await pg.query("SELECT id::text AS id FROM public.users")
    await wipeGraphUsers(
      driver,
      database,
      all.rows.map((entry) => entry.id as string)
    )
  }

  const users = await forEachPage(
    pg,
    {
      select: `jsonb_build_object(
        'id', u.id,
        'props', jsonb_strip_nulls(jsonb_build_object(
          'id', u.id, 'username', u.username, 'name', u.name, 'avatar_url', u.avatar_url,
          'grandfathered_item_count', u.grandfathered_item_count, 'is_sandbox', u.is_sandbox,
          'root_collection_visibility', coalesce(s.root_collection_visibility::text, 'private'),
          'root_share_financials', coalesce(s.root_share_financials, false),
          'root_wishlist_visibility', coalesce(s.root_wishlist_visibility::text, 'private'),
          'wishlist_link_enabled', coalesce(s.wishlist_link_enabled, false),
          'wishlist_share_token', s.wishlist_share_token,
          'profile_share_style', coalesce(s.profile_share_style, false),
          'bio', coalesce(p.bio, ''), 'avatar_asset_id', p.avatar_asset_id)),
        'sharing_revision', u.sharing_revision::text,
        'created_at', u.created_at, 'updated_at', u.updated_at,
        'sandbox_expires_at', u.sandbox_expires_at,
        'public_access_disabled_at', u.public_access_disabled_at)`,
      from: "public.users u LEFT JOIN public.user_settings s ON s.user_id = u.id LEFT JOIN public.public_profiles p ON p.user_id = u.id",
      where: ownedBy("u.id"),
      keyColumns: ["u.id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MERGE (u:User {id: row.id})
         SET u = row.props,
             u.sharing_revision = toInteger(row.sharing_revision),
             u.created_at = datetime(row.created_at),
             u.updated_at = datetime(row.updated_at),
             u.sandbox_expires_at = datetime(row.sandbox_expires_at),
             u.public_access_disabled_at = datetime(row.public_access_disabled_at)`,
        rows
      )
  )
  log(`users ${users}`)

  const boxLinks: { id: string; user: string; parent: string | null }[] = []
  const boxes = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('id', b.id, 'user', b.user_id, 'parent', b.parent_box_id,
        'created_at', b.created_at, 'updated_at', b.updated_at,
        'props', jsonb_strip_nulls(to_jsonb(b) - 'parent_box_id' - 'created_at' - 'updated_at'))`,
      from: "public.boxes b",
      where: ownedBy("b.user_id"),
      keyColumns: ["b.id"],
      params,
    },
    batchSize,
    async (rows) => {
      for (const row of rows) {
        boxLinks.push({ id: row.id as string, user: row.user as string, parent: (row.parent as string | null) ?? null })
      }
      await write(
        `UNWIND $rows AS row
         MATCH (u:User {id: row.user})
         CREATE (b:Box)
         SET b = row.props, b.created_at = datetime(row.created_at), b.updated_at = datetime(row.updated_at)
         CREATE (u)-[:OWNS]->(b)`,
        rows
      )
    }
  )
  // Parents second: every box of the page set exists by now.
  for (let start = 0; start < boxLinks.length; start += batchSize) {
    const page = boxLinks.slice(start, start + batchSize)
    await write(
      `UNWIND $rows AS row
       MATCH (u:User {id: row.user}) MATCH (b:Box {id: row.id})
       CREATE (u)-[:ROOT_BOX]->(b)`,
      page.filter((link) => link.parent === null)
    )
    await write(
      `UNWIND $rows AS row
       MATCH (b:Box {id: row.id}) MATCH (parent:Box {id: row.parent})
       CREATE (b)-[:CHILD_OF]->(parent)`,
      page.filter((link) => link.parent !== null)
    )
  }
  log(`boxes ${boxes}`)

  const tags = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('user', t.user_id, 'created_at', t.created_at, 'updated_at', t.updated_at,
        'props', jsonb_strip_nulls(to_jsonb(t) - 'created_at' - 'updated_at'))`,
      from: "public.tags t",
      where: ownedBy("t.user_id"),
      keyColumns: ["t.id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (u:User {id: row.user})
         CREATE (t:Tag)
         SET t = row.props, t.created_at = datetime(row.created_at), t.updated_at = datetime(row.updated_at)
         CREATE (u)-[:OWNS]->(t)`,
        rows
      )
  )
  log(`tags ${tags}`)

  const items = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('id', i.id, 'user', i.user_id, 'box', i.box_id, 'target', i.wishlist_target_box_id,
        'root', (i.box_id IS NULL AND NOT i.is_wishlist),
        'created_at', i.created_at, 'updated_at', i.updated_at, 'acquisition_date', i.acquisition_date,
        'props', jsonb_strip_nulls(to_jsonb(i) - 'box_id' - 'wishlist_target_box_id' - 'created_at' - 'updated_at' - 'acquisition_date'))`,
      from: "public.items i",
      where: ownedBy("i.user_id"),
      keyColumns: ["i.id"],
      params,
    },
    batchSize,
    async (rows) => {
      await write(
        `UNWIND $rows AS row
         MATCH (u:User {id: row.user})
         CREATE (i:Item)
         SET i = row.props, i.created_at = datetime(row.created_at), i.updated_at = datetime(row.updated_at),
             i.acquisition_date = date(row.acquisition_date)
         CREATE (u)-[:OWNS]->(i)
         FOREACH (_ IN CASE WHEN row.root THEN [1] ELSE [] END | CREATE (u)-[:ROOT_ITEM]->(i))`,
        rows
      )
      await write(
        `UNWIND $rows AS row
         MATCH (i:Item {id: row.id}) MATCH (b:Box {id: row.box})
         CREATE (i)-[:IN_BOX]->(b)`,
        rows.filter((row) => row.box !== null && row.box !== undefined)
      )
      await write(
        `UNWIND $rows AS row
         MATCH (i:Item {id: row.id}) MATCH (b:Box {id: row.target})
         CREATE (i)-[:WISHLIST_FOR]->(b)`,
        rows.filter((row) => row.target !== null && row.target !== undefined)
      )
    }
  )
  log(`items ${items}`)

  const itemTags = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('item', it.item_id, 'tag', it.tag_id)`,
      from: "public.item_tags it JOIN public.items i ON i.id = it.item_id",
      where: ownedBy("i.user_id"),
      keyColumns: ["it.item_id", "it.tag_id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (i:Item {id: row.item}) MATCH (t:Tag {id: row.tag})
         CREATE (i)-[:TAGGED]->(t)`,
        rows
      )
  )
  log(`item tags ${itemTags}`)

  const photos = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('item', p.item_id, 'uploaded_at', p.uploaded_at,
        'props', jsonb_strip_nulls(to_jsonb(p) - 'item_id' - 'uploaded_at'))`,
      from: "public.photos p JOIN public.items i ON i.id = p.item_id",
      where: ownedBy("i.user_id"),
      keyColumns: ["p.id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (i:Item {id: row.item})
         CREATE (p:Photo)
         SET p = row.props, p.uploaded_at = datetime(row.uploaded_at)
         CREATE (i)-[:HAS_PHOTO]->(p)`,
        rows
      )
  )
  log(`photos ${photos}`)

  const valuePoints = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('item', v.item_id, 'id', v.id, 'value', v.value, 'recorded_at', v.recorded_at)`,
      from: "public.value_history v JOIN public.items i ON i.id = v.item_id",
      where: ownedBy("i.user_id"),
      keyColumns: ["v.id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (i:Item {id: row.item})
         CREATE (v:ValuePoint {id: row.id, value: row.value, recorded_at: datetime(row.recorded_at)})
         CREATE (i)-[:HAS_VALUE]->(v)`,
        rows
      )
  )
  log(`value points ${valuePoints}`)

  // Social rows touch two users. A row is copied only when both ends are in the graph.
  const eitherEnd = (a: string, b: string) => (scoped ? [`(${a} = ANY($1::uuid[]) OR ${b} = ANY($1::uuid[]))`] : [])
  const friendships = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('low', f.user_low, 'high', f.user_high, 'requested_by', f.requested_by,
        'other', CASE WHEN f.requested_by = f.user_low THEN f.user_high ELSE f.user_low END,
        'status', f.status, 'request_id', f.request_id, 'version', f.version::text,
        'created_at', f.created_at, 'accepted_at', f.accepted_at)`,
      from: "public.social_friendships f",
      where: eitherEnd("f.user_low", "f.user_high"),
      keyColumns: ["f.user_low", "f.user_high"],
      params,
    },
    batchSize,
    async (rows) => {
      await write(
        `UNWIND $rows AS row
         MATCH (a:User {id: row.low}) MATCH (b:User {id: row.high})
         MERGE (a)-[r:FRIENDS_WITH]->(b)
         SET r = {request_id: row.request_id, requested_by: row.requested_by, version: toInteger(row.version),
                  created_at: datetime(row.created_at), accepted_at: datetime(row.accepted_at)}`,
        rows.filter((row) => row.status === "accepted")
      )
      await write(
        `UNWIND $rows AS row
         MATCH (a:User {id: row.requested_by}) MATCH (b:User {id: row.other})
         MERGE (a)-[r:REQUESTED]->(b)
         SET r = {request_id: row.request_id, version: toInteger(row.version), created_at: datetime(row.created_at)}`,
        rows.filter((row) => row.status === "pending")
      )
    }
  )
  const blocks = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('blocker', k.blocker_id, 'blocked', k.blocked_id, 'created_at', k.created_at)`,
      from: "public.user_blocks k",
      where: eitherEnd("k.blocker_id", "k.blocked_id"),
      keyColumns: ["k.blocker_id", "k.blocked_id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (a:User {id: row.blocker}) MATCH (b:User {id: row.blocked})
         MERGE (a)-[r:BLOCKS]->(b)
         SET r.created_at = datetime(row.created_at)`,
        rows
      )
  )
  const notifications = await forEachPage(
    pg,
    {
      select: `jsonb_build_object('created_at', n.created_at, 'read_at', n.read_at, 'resolved_at', n.resolved_at,
        'props', jsonb_build_object('id', n.id, 'recipient_id', n.recipient_id, 'actor_id', n.actor_id,
                                    'kind', n.kind, 'event_id', n.event_id))`,
      from: "public.social_notifications n",
      where: eitherEnd("n.recipient_id", "n.actor_id"),
      keyColumns: ["n.id"],
      params,
    },
    batchSize,
    (rows) =>
      write(
        `UNWIND $rows AS row
         MATCH (recipient:User {id: row.props.recipient_id}) MATCH (actor:User {id: row.props.actor_id})
         MERGE (n:Notification {id: row.props.id})
         SET n = row.props, n.created_at = datetime(row.created_at),
             n.read_at = datetime(row.read_at), n.resolved_at = datetime(row.resolved_at)
         MERGE (n)-[:TO]->(recipient)
         MERGE (n)-[:FROM]->(actor)`,
        rows
      )
  )
  log(`friendships ${friendships}, blocks ${blocks}, notifications ${notifications}`)

  return { users, boxes, tags, items, itemTags, photos, valuePoints, friendships, blocks, notifications }
}
