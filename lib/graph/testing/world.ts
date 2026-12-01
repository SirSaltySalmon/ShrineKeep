import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import pg from "pg"
import { getGraphDatabase, getGraphDriver } from "../driver"
import { importUsersFromPostgres, wipeGraphUsers } from "../import/import-users"
import { mapBox, mapItem, mapPhoto, mapTag, mapValuePoint, plainProperties } from "../mappers"
import { readRows } from "../tx"
import { LOCAL_STACK, pointGraphAtLocalStack } from "./env"
import { createLocalSupabase } from "./local-supabase"

pointGraphAtLocalStack()

let pool: pg.Pool | undefined

/** Superuser connection to the local Postgres. Bypasses RLS; triggers still fire. */
export function getLocalPg(): pg.Pool {
  if (!pool) pool = new pg.Pool({ connectionString: LOCAL_STACK.pgUrl, max: 8 })
  return pool
}

export async function closeLocalPg(): Promise<void> {
  const current = pool
  pool = undefined
  if (current) await current.end()
}

export interface ParityUser {
  id: string
  /** supabase-js as this signed-in user: RLS, triggers and grants apply. */
  supabase: SupabaseClient
}

/**
 * A set of fresh users that exist in both stores, for comparing the Supabase
 * implementation of something with its Neo4j implementation.
 *
 * Postgres is the source of the fixture: seed there (SQL, `seedCollection`, or
 * the existing app code through `user.supabase`), then `syncGraph()` copies the
 * users' data into Neo4j with the same importer the real migration uses.
 */
export interface ParityWorld {
  users: ParityUser[]
  /** `users[0]`. */
  owner: ParityUser
  /** supabase-js as `service_role`, the client the `sharing_*`, `social_*` and `media_*` RPCs need. */
  service: SupabaseClient
  pg: pg.Pool
  /** Replace the world's users in Neo4j with their current Postgres state. */
  syncGraph(): Promise<void>
  /** Remove the world's users from both stores. Call in `afterAll`. */
  cleanup(): Promise<void>
}

export async function createParityWorld(options: { users?: number } = {}): Promise<ParityWorld> {
  const db = getLocalPg()
  const count = options.users ?? 1
  const users: ParityUser[] = []
  for (let index = 0; index < count; index++) {
    const id = randomUUID()
    // The auth trigger creates the public.users and user_settings rows, as on signup.
    await db.query("INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, $3)", [
      id,
      `${id}@parity.local`,
      JSON.stringify({ username: `parity_${id.slice(0, 13)}`, name: `Parity ${index + 1}` }),
    ])
    users.push({ id, supabase: createLocalSupabase("authenticated", id) })
  }
  const ids = users.map((user) => user.id)
  const world: ParityWorld = {
    users,
    owner: users[0],
    service: createLocalSupabase("service_role"),
    pg: db,
    async syncGraph() {
      await importUsersFromPostgres({ pg: db, driver: getGraphDriver(), database: getGraphDatabase(), userIds: ids })
    },
    async cleanup() {
      await wipeGraphUsers(getGraphDriver(), getGraphDatabase(), ids, { removeUserNodes: true })
      // Photos that reference an asset block the asset delete; they go first.
      await db.query(
        "DELETE FROM public.photos p USING public.items i WHERE i.id = p.item_id AND i.user_id = ANY($1::uuid[]) AND p.asset_id IS NOT NULL",
        [ids]
      )
      await db.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = ANY($1::uuid[])", [ids])
      // media_assets has no FK to users by design; clear it before the cascade.
      await db.query("DELETE FROM public.media_assets WHERE owner_id = ANY($1::uuid[])", [ids])
      await db.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [ids])
    },
  }
  await world.syncGraph()
  return world
}

export interface ItemSpec {
  name: string
  description?: string
  current_value?: number
  acquisition_price?: number
  acquisition_date?: string
  expected_price?: number
  /** Wishlist item. Inside a box it targets that box; at the root it has no target. */
  is_wishlist?: boolean
  /** Tag names from `CollectionSpec.tags`. */
  tags?: string[]
  values?: { value: number; recorded_at: string }[]
  /** Number of photo rows (no real files). */
  photos?: number
}

export interface BoxSpec {
  name: string
  description?: string
  children?: BoxSpec[]
  items?: ItemSpec[]
}

export interface CollectionSpec {
  tags?: { name: string; color?: string }[]
  boxes?: BoxSpec[]
  rootItems?: ItemSpec[]
}

export interface SeededCollection {
  /** Box id by name. Names must be unique within one spec. */
  boxIds: Record<string, string>
  itemIds: Record<string, string>
  tagIds: Record<string, string>
}

/**
 * Insert a small collection for `userId` into Postgres (triggers fire, so
 * audiences are inherited and revisions bump as in production). Does not sync
 * the graph: call `world.syncGraph()` when the fixture is complete.
 */
export async function seedCollection(world: ParityWorld, userId: string, spec: CollectionSpec): Promise<SeededCollection> {
  const db = world.pg
  const seeded: SeededCollection = { boxIds: {}, itemIds: {}, tagIds: {} }

  for (const tag of spec.tags ?? []) {
    const result = await db.query(
      "INSERT INTO public.tags (user_id, name, color) VALUES ($1, $2, $3) RETURNING id",
      [userId, tag.name, tag.color ?? "blue"]
    )
    seeded.tagIds[tag.name] = result.rows[0].id
  }

  const insertItem = async (item: ItemSpec, boxId: string | null, position: number) => {
    const wishlist = item.is_wishlist === true
    const result = await db.query(
      `INSERT INTO public.items (user_id, box_id, wishlist_target_box_id, name, description, current_value,
         acquisition_price, acquisition_date, expected_price, is_wishlist, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        userId,
        wishlist ? null : boxId,
        wishlist ? boxId : null,
        item.name,
        item.description ?? null,
        item.current_value ?? null,
        item.acquisition_price ?? null,
        item.acquisition_date ?? null,
        item.expected_price ?? null,
        wishlist,
        position,
      ]
    )
    const itemId = result.rows[0].id as string
    seeded.itemIds[item.name] = itemId
    for (const tagName of item.tags ?? []) {
      const tagId = seeded.tagIds[tagName]
      if (!tagId) throw new Error(`seedCollection: unknown tag "${tagName}"`)
      await db.query("INSERT INTO public.item_tags (item_id, tag_id) VALUES ($1, $2)", [itemId, tagId])
    }
    for (const point of item.values ?? []) {
      await db.query("INSERT INTO public.value_history (item_id, value, recorded_at) VALUES ($1, $2, $3)", [
        itemId,
        point.value,
        point.recorded_at,
      ])
    }
    for (let index = 0; index < (item.photos ?? 0); index++) {
      await db.query("INSERT INTO public.photos (item_id, url, storage_path, is_thumbnail) VALUES ($1, $2, $3, $4)", [
        itemId,
        `https://example.invalid/${itemId}/${index}.jpg`,
        `${userId}/items/${itemId}-${index}.jpg`,
        index === 0,
      ])
    }
  }

  const insertBox = async (box: BoxSpec, parentId: string | null, position: number) => {
    const result = await db.query(
      "INSERT INTO public.boxes (user_id, parent_box_id, name, description, position) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [userId, parentId, box.name, box.description ?? null, position]
    )
    const boxId = result.rows[0].id as string
    seeded.boxIds[box.name] = boxId
    const items = box.items ?? []
    for (let index = 0; index < items.length; index++) await insertItem(items[index], boxId, index)
    const children = box.children ?? []
    for (let index = 0; index < children.length; index++) await insertBox(children[index], boxId, index)
  }

  const boxes = spec.boxes ?? []
  for (let index = 0; index < boxes.length; index++) await insertBox(boxes[index], null, index)
  const rootItems = spec.rootItems ?? []
  for (let index = 0; index < rootItems.length; index++) await insertItem(rootItems[index], null, index)
  return seeded
}

/** Everything one user owns, in a canonical order, in the row shapes PostgREST returns. */
export interface CollectionSnapshot {
  user: Record<string, unknown>
  boxes: Record<string, unknown>[]
  items: Record<string, unknown>[]
  tags: Record<string, unknown>[]
  itemTags: { item_id: string; tag_id: string }[]
  photos: Record<string, unknown>[]
  valuePoints: Record<string, unknown>[]
}

function byId(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

function byPair(a: { item_id: string; tag_id: string }, b: { item_id: string; tag_id: string }): number {
  const left = `${a.item_id}:${a.tag_id}`
  const right = `${b.item_id}:${b.tag_id}`
  return left < right ? -1 : left > right ? 1 : 0
}

const USER_SHARING_COLUMNS = [
  "id",
  "name",
  "sharing_revision",
  "root_collection_visibility",
  "root_share_financials",
  "root_wishlist_visibility",
  "wishlist_link_enabled",
  "wishlist_share_token",
  "profile_share_style",
  "bio",
] as const

/** The user's collection as Postgres has it. */
export async function snapshotPostgres(world: ParityWorld, userId: string): Promise<CollectionSnapshot> {
  const db = world.pg
  const json = async (sql: string) => (await db.query(sql, [userId])).rows.map((row) => row.row as Record<string, unknown>)
  const user = await json(
    `SELECT jsonb_build_object('id', u.id, 'name', u.name, 'sharing_revision', u.sharing_revision,
       'root_collection_visibility', coalesce(s.root_collection_visibility::text, 'private'),
       'root_share_financials', coalesce(s.root_share_financials, false),
       'root_wishlist_visibility', coalesce(s.root_wishlist_visibility::text, 'private'),
       'wishlist_link_enabled', coalesce(s.wishlist_link_enabled, false),
       'wishlist_share_token', s.wishlist_share_token,
       'profile_share_style', coalesce(s.profile_share_style, false),
       'bio', coalesce(p.bio, '')) AS row
     FROM public.users u
     LEFT JOIN public.user_settings s ON s.user_id = u.id
     LEFT JOIN public.public_profiles p ON p.user_id = u.id
     WHERE u.id = $1`
  )
  const itemTags = await db.query(
    `SELECT it.item_id::text AS item_id, it.tag_id::text AS tag_id
     FROM public.item_tags it JOIN public.items i ON i.id = it.item_id WHERE i.user_id = $1`,
    [userId]
  )
  return {
    user: user[0],
    boxes: (await json("SELECT to_jsonb(b) AS row FROM public.boxes b WHERE b.user_id = $1")).sort(byId),
    items: (await json("SELECT to_jsonb(i) AS row FROM public.items i WHERE i.user_id = $1")).sort(byId),
    tags: (await json("SELECT to_jsonb(t) AS row FROM public.tags t WHERE t.user_id = $1")).sort(byId),
    itemTags: (itemTags.rows as { item_id: string; tag_id: string }[]).sort(byPair),
    photos: (
      await json(
        "SELECT to_jsonb(p) AS row FROM public.photos p JOIN public.items i ON i.id = p.item_id WHERE i.user_id = $1"
      )
    ).sort(byId),
    valuePoints: (
      await json(
        "SELECT to_jsonb(v) AS row FROM public.value_history v JOIN public.items i ON i.id = v.item_id WHERE i.user_id = $1"
      )
    ).sort(byId),
  }
}

/** The user's collection as Neo4j has it, mapped to the same row shapes. */
export async function snapshotGraph(userId: string): Promise<CollectionSnapshot> {
  const params = { userId }
  const userRows = await readRows("MATCH (u:User {id: $userId}) RETURN u", params)
  const userProps = userRows.length ? plainProperties(userRows[0].u) : {}
  const user: Record<string, unknown> = {}
  for (const column of USER_SHARING_COLUMNS) user[column] = column in userProps ? userProps[column] : null
  const boxes = await readRows(
    "MATCH (:User {id: $userId})-[:OWNS]->(b:Box) OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box) RETURN b, parent.id AS parent_box_id",
    params
  )
  const items = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     OPTIONAL MATCH (i)-[:IN_BOX]->(box:Box)
     OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box)
     RETURN i, box.id AS box_id, target.id AS wishlist_target_box_id`,
    params
  )
  const tags = await readRows("MATCH (:User {id: $userId})-[:OWNS]->(t:Tag) RETURN t", params)
  const itemTags = await readRows(
    "MATCH (:User {id: $userId})-[:OWNS]->(i:Item)-[:TAGGED]->(t:Tag) RETURN i.id AS item_id, t.id AS tag_id",
    params
  )
  const photos = await readRows(
    "MATCH (:User {id: $userId})-[:OWNS]->(i:Item)-[:HAS_PHOTO]->(p:Photo) RETURN p, i.id AS item_id",
    params
  )
  const valuePoints = await readRows(
    "MATCH (:User {id: $userId})-[:OWNS]->(i:Item)-[:HAS_VALUE]->(v:ValuePoint) RETURN v, i.id AS item_id",
    params
  )
  return {
    user,
    boxes: boxes.map((row) => mapBox(row.b, row.parent_box_id)).sort(byId),
    items: items.map((row) => mapItem(row.i, row.box_id, row.wishlist_target_box_id)).sort(byId),
    tags: tags.map((row) => mapTag(row.t)).sort(byId),
    itemTags: (itemTags as unknown as { item_id: string; tag_id: string }[]).sort(byPair),
    photos: photos.map((row) => mapPhoto(row.p, row.item_id as string)).sort(byId),
    valuePoints: valuePoints.map((row) => mapValuePoint(row.v, row.item_id as string)).sort(byId),
  }
}

/**
 * A snapshot with ids replaced by names and timestamps/revisions removed, for
 * comparing two stores after each applied the same write independently (their
 * generated ids and clocks differ). Box and item names must be unique.
 */
export function comparableSnapshot(snapshot: CollectionSnapshot): Record<string, unknown> {
  const boxName: Record<string, string> = {}
  for (const box of snapshot.boxes) boxName[box.id as string] = box.name as string
  const itemName: Record<string, string> = {}
  for (const item of snapshot.items) itemName[item.id as string] = item.name as string
  const tagName: Record<string, string> = {}
  for (const tag of snapshot.tags) tagName[tag.id as string] = tag.name as string
  const strip = (row: Record<string, unknown>, drop: string[]) => {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(row)) if (drop.indexOf(key) < 0) out[key] = row[key]
    return out
  }
  const named = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0
  const volatile = ["id", "user_id", "created_at", "updated_at"]
  return {
    user: strip(snapshot.user, ["id", "name", "sharing_revision"]),
    boxes: snapshot.boxes
      .map((box): Record<string, unknown> => ({
        ...strip(box, volatile.concat(["parent_box_id"])),
        parent: box.parent_box_id ? boxName[box.parent_box_id as string] : null,
      }))
      .sort(named),
    items: snapshot.items
      .map((item): Record<string, unknown> => ({
        ...strip(item, volatile.concat(["box_id", "wishlist_target_box_id"])),
        box: item.box_id ? boxName[item.box_id as string] : null,
        wishlist_target: item.wishlist_target_box_id ? boxName[item.wishlist_target_box_id as string] : null,
      }))
      .sort(named),
    tags: snapshot.tags.map((tag) => strip(tag, volatile)).sort(named),
    itemTags: snapshot.itemTags.map((pair) => `${itemName[pair.item_id]} # ${tagName[pair.tag_id]}`).sort(),
    photos: snapshot.photos
      .map((photo) => `${itemName[photo.item_id as string]} | ${photo.is_thumbnail ? "thumbnail" : "photo"}`)
      .sort(),
    valuePoints: snapshot.valuePoints
      .map((point) => `${itemName[point.item_id as string]} | ${point.value} | ${new Date(point.recorded_at as string).toISOString()}`)
      .sort(),
  }
}
