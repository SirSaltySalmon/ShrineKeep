import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createParityWorld,
  seedCollection,
  snapshotGraph,
  type CollectionSpec,
  type ParityWorld,
} from "@/lib/graph/testing/world"
import { plainProperties } from "@/lib/graph/mappers"
import { readRows, writeRows } from "@/lib/graph/tx"
import { clearGraphAvatar, deleteGraphAccount } from "./neo4j"

function collection(prefix: string): CollectionSpec {
  return {
    tags: [{ name: `${prefix} tag one` }, { name: `${prefix} tag two`, color: "red" }],
    boxes: [
      {
        name: `${prefix} shelf`,
        items: [
          {
            name: `${prefix} figure`,
            current_value: 40,
            tags: [`${prefix} tag one`],
            photos: 2,
            values: [
              { value: 30, recorded_at: "2026-01-01T00:00:00.000Z" },
              { value: 40, recorded_at: "2026-02-01T00:00:00.000Z" },
            ],
          },
          { name: `${prefix} wanted`, is_wishlist: true, expected_price: 15 },
        ],
        children: [
          {
            name: `${prefix} drawer`,
            items: [{ name: `${prefix} coin`, tags: [`${prefix} tag one`, `${prefix} tag two`], photos: 1 }],
          },
        ],
      },
    ],
    rootItems: [{ name: `${prefix} loose`, values: [{ value: 5, recorded_at: "2026-03-01T00:00:00.000Z" }] }],
  }
}

/** Everything in the graph that belongs to or touches `userId`, as counts. */
async function footprint(userId: string) {
  const rows = await readRows(
    `RETURN
       COUNT { MATCH (u:User {id: $id}) } AS user,
       COUNT { MATCH (n:Box {user_id: $id}) } AS boxes,
       COUNT { MATCH (n:Item {user_id: $id}) } AS items,
       COUNT { MATCH (n:Tag {user_id: $id}) } AS tags,
       COUNT { MATCH (n:Notification) WHERE n.recipient_id = $id OR n.actor_id = $id } AS notifications,
       COUNT { MATCH (u:User {id: $id})--(other) } AS attached`,
    { id: userId }
  )
  return rows[0]
}

async function nodesById(label: "Photo" | "ValuePoint", ids: string[]): Promise<number> {
  const query =
    label === "Photo"
      ? "RETURN COUNT { MATCH (n:Photo) WHERE n.id IN $ids } AS n"
      : "RETURN COUNT { MATCH (n:ValuePoint) WHERE n.id IN $ids } AS n"
  return (await readRows(query, { ids }))[0].n as number
}

describe("deleteGraphAccount", () => {
  let world: ParityWorld
  let victim: string
  let friend: string
  let other: string
  const photoIds: string[] = []
  const valueIds: string[] = []
  const probeLabel = "AccountLifecycleProbe"

  beforeAll(async () => {
    world = await createParityWorld({ users: 3 })
    victim = world.users[0].id
    friend = world.users[1].id
    other = world.users[2].id
    await seedCollection(world, victim, collection("victim"))
    await seedCollection(world, friend, collection("friend"))
    await seedCollection(world, other, collection("other"))

    const db = world.pg
    const low = (a: string, b: string) => (a < b ? [a, b] : [b, a])
    const accepted = async (requester: string, target: string) => {
      const [userLow, userHigh] = low(requester, target)
      await db.query(
        "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $3, 'accepted', now())",
        [userLow, userHigh, requester]
      )
    }
    // Friendships where the victim is the requester and where the victim was asked.
    await accepted(victim, friend)
    await accepted(other, friend)
    const [pendingLow, pendingHigh] = low(other, victim)
    await db.query(
      "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status) VALUES ($1, $2, $3, 'pending')",
      [pendingLow, pendingHigh, other]
    )
    // Blocks in both directions, plus one between the other two users.
    await db.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($3, $4), ($5, $6)", [
      victim,
      other,
      friend,
      victim,
      other,
      friend,
    ])
    const notify = (recipient: string, actor: string, kind: string) =>
      db.query(
        "INSERT INTO public.social_notifications (recipient_id, actor_id, kind, event_id) VALUES ($1, $2, $3, $4)",
        [recipient, actor, kind, randomUUID()]
      )
    await notify(victim, other, "request")
    await notify(friend, victim, "acceptance")
    await notify(friend, other, "acceptance")

    await world.syncGraph()

    // A node another unit could hang off the user (a rate-limit window, a receipt).
    await writeRows(
      `MATCH (v:User {id: $victim}), (f:User {id: $friend})
       CREATE (:${probeLabel} {owner: $victim})-[:LIMITS]->(v)
       CREATE (:${probeLabel} {owner: $friend})-[:LIMITS]->(f)`,
      { victim, friend }
    )

    const owned = await readRows(
      `MATCH (:User {id: $id})-[:OWNS]->(i:Item)
       OPTIONAL MATCH (i)-[:HAS_PHOTO]->(p:Photo)
       OPTIONAL MATCH (i)-[:HAS_VALUE]->(v:ValuePoint)
       RETURN collect(DISTINCT p.id) AS photos, collect(DISTINCT v.id) AS values`,
      { id: victim }
    )
    photoIds.push(...(owned[0].photos as string[]))
    valueIds.push(...(owned[0].values as string[]))
  })

  afterAll(async () => {
    await writeRows(`MATCH (n:${probeLabel}) WHERE n.owner IN $ids DETACH DELETE n`, {
      ids: [victim, friend, other],
    })
    await world.cleanup()
  })

  it("removes the user's whole graph and leaves everyone else's intact", async () => {
    const before = await footprint(victim)
    expect(before).toMatchObject({ user: 1, boxes: 2, items: 4, tags: 2, notifications: 2 })
    expect(photoIds).toHaveLength(3)
    expect(valueIds).toHaveLength(3)
    const friendBefore = await snapshotGraph(friend)
    const otherBefore = await snapshotGraph(other)

    await deleteGraphAccount(victim)

    expect(await footprint(victim)).toEqual({ user: 0, boxes: 0, items: 0, tags: 0, notifications: 0, attached: 0 })
    expect(await nodesById("Photo", photoIds)).toBe(0)
    expect(await nodesById("ValuePoint", valueIds)).toBe(0)
    expect((await readRows(`RETURN COUNT { MATCH (n:${probeLabel} {owner: $id}) } AS n`, { id: victim }))[0].n).toBe(0)

    // The other two users: collections, their friendship, block and notification survive.
    expect(await snapshotGraph(friend)).toEqual(friendBefore)
    expect(await snapshotGraph(other)).toEqual(otherBefore)
    const survivors = await readRows(
      `MATCH (f:User {id: $friend}), (o:User {id: $other})
       RETURN COUNT { (f)-[:FRIENDS_WITH]-(o) } AS friends,
              COUNT { (o)-[:BLOCKS]->(f) } AS blocks,
              COUNT { (n:Notification)-[:TO]->(f) WHERE (n)-[:FROM]->(o) } AS notifications,
              COUNT { (:${probeLabel} {owner: $friend})-[:LIMITS]->(f) } AS probes,
              COUNT { (f)-[:FRIENDS_WITH|REQUESTED|BLOCKS]-() } AS friendSocial`,
      { friend, other }
    )
    expect(survivors[0]).toEqual({ friends: 1, blocks: 1, notifications: 1, probes: 1, friendSocial: 2 })
  })

  it("is safe to run again", async () => {
    const friendBefore = await snapshotGraph(friend)
    await expect(deleteGraphAccount(victim)).resolves.toBeUndefined()
    expect(await footprint(victim)).toEqual({ user: 0, boxes: 0, items: 0, tags: 0, notifications: 0, attached: 0 })
    expect(await snapshotGraph(friend)).toEqual(friendBefore)
  })

  it("rejects an id that is not a UUID before reaching Cypher", async () => {
    await expect(deleteGraphAccount("not-a-uuid")).rejects.toThrow("user id must be a UUID")
  })
})

describe("clearGraphAvatar", () => {
  let world: ParityWorld
  const assetIds: string[] = []

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    for (const user of world.users) {
      const asset = await world.pg.query(
        `INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state)
         VALUES ($1, 'avatars', $2, 'image/png', 100, 'ready') RETURNING id`,
        [user.id, `${user.id}/avatar.png`]
      )
      assetIds.push(asset.rows[0].id as string)
      await world.pg.query(
        "INSERT INTO public.public_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
        [user.id]
      )
      await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = $2 WHERE user_id = $1", [
        user.id,
        asset.rows[0].id,
      ])
      await world.pg.query("UPDATE public.users SET avatar_url = $2 WHERE id = $1", [
        user.id,
        `https://example.invalid/${user.id}/avatar.png`,
      ])
    }
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = ANY($1::uuid[])", [
      world.users.map((user) => user.id),
    ])
    await world.cleanup()
  })

  async function graphUser(id: string) {
    const rows = await readRows("MATCH (u:User {id: $id}) RETURN u", { id })
    return plainProperties(rows[0].u)
  }

  it("leaves the User node as a fresh copy of the cleared Postgres row", async () => {
    const [viaSupabase, viaGraph] = world.users
    const before = await graphUser(viaGraph.id)
    expect(before.avatar_url).toBeTruthy()
    expect(before.avatar_asset_id).toBe(assetIds[1])

    // What the route does in Postgres: service client for the profile, the user's own client for users.
    const profile = await world.service
      .from("public_profiles")
      .update({ avatar_asset_id: null, updated_at: new Date().toISOString() })
      .eq("user_id", viaSupabase.id)
    expect(profile.error).toBeNull()
    const users = await viaSupabase.supabase
      .from("users")
      .update({ avatar_url: null, updated_at: new Date().toISOString() })
      .eq("id", viaSupabase.id)
    expect(users.error).toBeNull()

    await clearGraphAvatar(viaGraph.id)

    // Read the graph-cleared node first: re-importing below replaces both users' nodes.
    const fromGraph = await graphUser(viaGraph.id)
    // Re-import the Postgres side so it describes the cleared row.
    const supabaseRevisionBefore = (await graphUser(viaSupabase.id)).sharing_revision
    await world.syncGraph()
    const fromPostgres = await graphUser(viaSupabase.id)
    for (const node of [fromPostgres, fromGraph]) {
      expect(node.avatar_url).toBeUndefined()
      expect(node.avatar_asset_id).toBeUndefined()
    }
    // The public_profiles update bumps the sharing revision once; so does the graph.
    expect(fromPostgres.sharing_revision).toBe((supabaseRevisionBefore as number) + 1)
    expect(fromGraph.sharing_revision).toBe((before.sharing_revision as number) + 1)
    expect(Date.parse(String(fromGraph.updated_at))).toBeGreaterThan(Date.parse(String(before.updated_at)))
  })

  it("matches nothing for a user with no node", async () => {
    await expect(clearGraphAvatar(randomUUID())).resolves.toBeUndefined()
  })
})
