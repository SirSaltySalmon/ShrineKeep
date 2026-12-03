import neo4j, { type Driver } from "neo4j-driver"
import type { Pool } from "pg"
import { mapBox, mapItem, mapPhoto, mapTag, mapValuePoint, pgTimestamp, plainProperties } from "../mappers"
import type { GraphParams, GraphRow } from "../tx"

/**
 * One user's data as Postgres has it and as Neo4j has it, in the same row
 * shapes, so the two can be compared field by field. Used by the parity tests
 * (through `lib/graph/testing/world.ts`) and by `graph:verify` against any
 * target, so nothing here uses the app's singletons: callers pass a pool and a
 * graph reader.
 */

/** Runs one read statement and returns its rows as plain objects. */
export type GraphReader = (cypher: string, params?: GraphParams) => Promise<GraphRow[]>

/** A `GraphReader` over a driver (auto-commit reads, routed to readers). */
export function graphReader(driver: Driver, database: string): GraphReader {
  return async (cypher, params = {}) => {
    const result = await driver.executeQuery(cypher, params, { database, routing: neo4j.routing.READ })
    return result.records.map((record) => record.toObject() as GraphRow)
  }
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

/** The social rows that touch one user, in a canonical order. */
export interface SocialSnapshot {
  /** Accepted and pending rows of `social_friendships` with this user at either end. */
  friendships: Record<string, unknown>[]
  /** `user_blocks` rows with this user at either end. */
  blocks: Record<string, unknown>[]
  /** `social_notifications` addressed to this user. */
  notifications: Record<string, unknown>[]
}

function byId(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

function byPair(a: { item_id: string; tag_id: string }, b: { item_id: string; tag_id: string }): number {
  const left = `${a.item_id}:${a.tag_id}`
  const right = `${b.item_id}:${b.tag_id}`
  return left < right ? -1 : left > right ? 1 : 0
}

function byKey(key: (row: Record<string, unknown>) => string) {
  return (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const left = key(a)
    const right = key(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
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
export async function snapshotPostgresCollection(db: Pool, userId: string): Promise<CollectionSnapshot> {
  const json = async (sql: string) =>
    (await db.query(sql, [userId])).rows.map((row) => row.row as Record<string, unknown>)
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
export async function snapshotGraphCollection(read: GraphReader, userId: string): Promise<CollectionSnapshot> {
  const params = { userId }
  const userRows = await read("MATCH (u:User {id: $userId}) RETURN u", params)
  const userProps = userRows.length ? plainProperties(userRows[0].u) : {}
  const user: Record<string, unknown> = {}
  for (const column of USER_SHARING_COLUMNS) user[column] = column in userProps ? userProps[column] : null
  const boxes = await read(
    "MATCH (:User {id: $userId})-[:OWNS]->(b:Box) OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box) RETURN b, parent.id AS parent_box_id",
    params
  )
  const items = await read(
    `MATCH (:User {id: $userId})-[:OWNS]->(i:Item)
     OPTIONAL MATCH (i)-[:IN_BOX]->(box:Box)
     OPTIONAL MATCH (i)-[:WISHLIST_FOR]->(target:Box)
     RETURN i, box.id AS box_id, target.id AS wishlist_target_box_id`,
    params
  )
  const tags = await read("MATCH (:User {id: $userId})-[:OWNS]->(t:Tag) RETURN t", params)
  const itemTags = await read(
    "MATCH (:User {id: $userId})-[:OWNS]->(i:Item)-[:TAGGED]->(t:Tag) RETURN i.id AS item_id, t.id AS tag_id",
    params
  )
  const photos = await read(
    "MATCH (:User {id: $userId})-[:OWNS]->(i:Item)-[:HAS_PHOTO]->(p:Photo) RETURN p, i.id AS item_id",
    params
  )
  const valuePoints = await read(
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

const friendshipKey = byKey((row) => `${row.user_low}:${row.user_high}`)
const blockKey = byKey((row) => `${row.blocker_id}:${row.blocked_id}`)

/** Social rows touching the user, as Postgres has them (only the statuses the graph models). */
export async function snapshotPostgresSocial(db: Pool, userId: string): Promise<SocialSnapshot> {
  const json = async (sql: string) =>
    (await db.query(sql, [userId])).rows.map((row) => row.row as Record<string, unknown>)
  const friendships = await json(
    `SELECT jsonb_build_object('user_low', f.user_low, 'user_high', f.user_high, 'status', f.status,
       'requested_by', f.requested_by, 'request_id', f.request_id, 'version', f.version::text,
       'created_at', f.created_at,
       'accepted_at', CASE WHEN f.status = 'accepted' THEN f.accepted_at END) AS row
     FROM public.social_friendships f
     WHERE (f.user_low = $1 OR f.user_high = $1) AND f.status IN ('accepted', 'pending')`
  )
  const blocks = await json(
    `SELECT jsonb_build_object('blocker_id', k.blocker_id, 'blocked_id', k.blocked_id, 'created_at', k.created_at) AS row
     FROM public.user_blocks k WHERE k.blocker_id = $1 OR k.blocked_id = $1`
  )
  const notifications = await json(
    `SELECT jsonb_build_object('id', n.id, 'recipient_id', n.recipient_id, 'actor_id', n.actor_id, 'kind', n.kind,
       'event_id', n.event_id, 'created_at', n.created_at, 'read_at', n.read_at, 'resolved_at', n.resolved_at) AS row
     FROM public.social_notifications n WHERE n.recipient_id = $1`
  )
  return {
    friendships: friendships.sort(friendshipKey),
    blocks: blocks.sort(blockKey),
    notifications: notifications.sort(byId),
  }
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (neo4j.isInt(value)) return (value as { toString(): string }).toString()
  return String(value)
}

/** Social rows touching the user, as Neo4j has them, in the Postgres row shapes. */
export async function snapshotGraphSocial(read: GraphReader, userId: string): Promise<SocialSnapshot> {
  const params = { userId }
  const accepted = await read(
    `MATCH (me:User {id: $userId})-[r:FRIENDS_WITH]-(other:User)
     RETURN CASE WHEN me.id < other.id THEN me.id ELSE other.id END AS user_low,
            CASE WHEN me.id < other.id THEN other.id ELSE me.id END AS user_high,
            r.requested_by AS requested_by, r.request_id AS request_id, toString(r.version) AS version,
            r.created_at AS created_at, r.accepted_at AS accepted_at`,
    params
  )
  const pending = await read(
    `MATCH (me:User {id: $userId})-[r:REQUESTED]-(other:User)
     WITH startNode(r) AS requester, endNode(r) AS target, r
     RETURN CASE WHEN requester.id < target.id THEN requester.id ELSE target.id END AS user_low,
            CASE WHEN requester.id < target.id THEN target.id ELSE requester.id END AS user_high,
            requester.id AS requested_by, r.request_id AS request_id, toString(r.version) AS version,
            r.created_at AS created_at`,
    params
  )
  const blocks = await read(
    `MATCH (:User {id: $userId})-[r:BLOCKS]-(:User)
     RETURN startNode(r).id AS blocker_id, endNode(r).id AS blocked_id, r.created_at AS created_at`,
    params
  )
  const notifications = await read("MATCH (n:Notification)-[:TO]->(:User {id: $userId}) RETURN n", params)
  const friendship = (row: GraphRow, status: string): Record<string, unknown> => ({
    user_low: row.user_low,
    user_high: row.user_high,
    status,
    requested_by: row.requested_by ?? null,
    request_id: row.request_id ?? null,
    version: text(row.version),
    created_at: pgTimestamp(row.created_at),
    accepted_at: status === "accepted" ? pgTimestamp(row.accepted_at) : null,
  })
  return {
    friendships: accepted
      .map((row) => friendship(row, "accepted"))
      .concat(pending.map((row) => friendship(row, "pending")))
      .sort(friendshipKey),
    blocks: blocks
      .map((row) => ({
        blocker_id: row.blocker_id,
        blocked_id: row.blocked_id,
        created_at: pgTimestamp(row.created_at),
      }))
      .sort(blockKey),
    notifications: notifications
      .map((row) => {
        const props = plainProperties(row.n)
        const out: Record<string, unknown> = {}
        ;["id", "recipient_id", "actor_id", "kind", "event_id", "created_at", "read_at", "resolved_at"].forEach(
          (key) => (out[key] = key in props ? props[key] : null)
        )
        return out
      })
      .sort(byId),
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
      .map(
        (point) =>
          `${itemName[point.item_id as string]} | ${point.value} | ${new Date(point.recorded_at as string).toISOString()}`
      )
      .sort(),
  }
}
