import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import pg from "pg"
import { getGraphDatabase, getGraphDriver } from "../driver"
import { importUsersFromPostgres, wipeGraphUsers } from "../import/import-users"
import { readRows } from "../tx"
import { snapshotGraphCollection, snapshotPostgresCollection, type CollectionSnapshot } from "../verify/snapshot"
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
      // Deleting a user queues an account purge (a trigger on public.users, where that migration is applied).
      // The world's users are gone from both stores already, so their rows only clutter the shared queue.
      const queue = await db.query("SELECT to_regclass('public.sandbox_purge_queue') IS NOT NULL AS present")
      if (queue.rows[0]?.present) {
        await db.query("DELETE FROM public.sandbox_purge_queue WHERE user_id = ANY($1::uuid[])", [ids])
      }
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
export async function seedCollection(
  world: ParityWorld,
  userId: string,
  spec: CollectionSpec
): Promise<SeededCollection> {
  const db = world.pg
  const seeded: SeededCollection = { boxIds: {}, itemIds: {}, tagIds: {} }

  for (const tag of spec.tags ?? []) {
    const result = await db.query("INSERT INTO public.tags (user_id, name, color) VALUES ($1, $2, $3) RETURNING id", [
      userId,
      tag.name,
      tag.color ?? "blue",
    ])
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

export type { CollectionSnapshot } from "../verify/snapshot"
export { comparableSnapshot } from "../verify/snapshot"

/** The user's collection as Postgres has it. */
export async function snapshotPostgres(world: ParityWorld, userId: string): Promise<CollectionSnapshot> {
  return snapshotPostgresCollection(world.pg, userId)
}

/** The user's collection as Neo4j has it, mapped to the same row shapes. */
export async function snapshotGraph(userId: string): Promise<CollectionSnapshot> {
  return snapshotGraphCollection((cypher, params) => readRows(cypher, params), userId)
}
