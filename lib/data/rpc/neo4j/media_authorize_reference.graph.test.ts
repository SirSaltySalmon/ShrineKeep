import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { callGraphRpc } from "@/lib/data/rpc"
import {
  cleanupMediaWorld,
  insertAsset as insertAssetFor,
  insertPhoto as insertPhotoFor,
  setAvatar as setAvatarFor,
} from "./media_testing"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

// The handlers read the asset registry with the service client: point it at the local PostgREST.
vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

/**
 * Differential tests: the graph handlers against the real SQL functions on the
 * same fixture, for every viewer kind. Photos of each item: one legacy upload
 * (storage path, no asset), one external https URL, one registered `ready`
 * asset; plus a registered asset that is no longer `ready`.
 */

let world: ParityWorld
let owner: string, friend: string, stranger: string, blockedByOwner: string, blocksOwner: string, disabled: string
let seeded: SeededCollection
const photoIds: Record<string, string> = {}
let disabledPhoto: string

const insertAsset = (userId: string, bucket: "item-photos" | "avatars") => insertAssetFor(world, userId, bucket)
const insertPhoto = (itemId: string, url: string, storagePath: string | null, assetId: string | null) =>
  insertPhotoFor(world, itemId, url, storagePath, assetId)
const setAvatar = (userId: string) => setAvatarFor(world, userId)

/** One photo of each kind on `itemId`, named `<label>:<kind>`. */
async function photosFor(userId: string, label: string, itemId: string): Promise<void> {
  const legacy = await world.pg.query("SELECT id FROM public.photos WHERE item_id = $1", [itemId])
  photoIds[`${label}:legacy`] = legacy.rows[0].id
  photoIds[`${label}:external`] = await insertPhoto(
    itemId,
    `https://images.example.com/${randomUUID()}.jpg`,
    null,
    null
  )
  const asset = await insertAsset(userId, "item-photos")
  photoIds[`${label}:registered`] = await insertPhoto(
    itemId,
    "https://example.invalid/registered.jpg",
    asset.path,
    asset.id
  )
}

beforeAll(async () => {
  world = await createParityWorld({ users: 6 })
  ;[owner, friend, stranger, blockedByOwner, blocksOwner, disabled] = world.users.map((user) => user.id)

  await world.pg.query(
    "UPDATE public.user_settings SET root_collection_visibility = 'public', root_wishlist_visibility = 'public' WHERE user_id = ANY($1::uuid[])",
    [[owner, disabled]]
  )
  seeded = await seedCollection(world, owner, {
    boxes: [
      {
        name: "Public",
        items: [
          { name: "PubItem", photos: 1 },
          { name: "PubWish", is_wishlist: true, photos: 1 },
        ],
      },
      {
        name: "Friends",
        items: [
          { name: "FriendsItem", photos: 1 },
          { name: "FriendsWish", is_wishlist: true, photos: 1 },
        ],
      },
      {
        name: "Private",
        items: [
          { name: "PrivItem", photos: 1 },
          { name: "PrivWish", is_wishlist: true, photos: 1 },
        ],
      },
    ],
    rootItems: [
      { name: "RootItem", photos: 1 },
      { name: "RootWish", is_wishlist: true, photos: 1 },
      { name: "DetachedPrivWish", is_wishlist: true, photos: 1 },
    ],
  })
  await world.pg.query(
    "UPDATE public.boxes SET collection_visibility = 'friends', wishlist_visibility = 'friends' WHERE id = $1",
    [seeded.boxIds.Friends]
  )
  await world.pg.query(
    "UPDATE public.boxes SET collection_visibility = 'private', wishlist_visibility = 'private' WHERE id = $1",
    [seeded.boxIds.Private]
  )
  await world.pg.query("UPDATE public.items SET wishlist_detached_visibility = 'private' WHERE id = $1", [
    seeded.itemIds.DetachedPrivWish,
  ])
  for (const name of Object.keys(seeded.itemIds)) await photosFor(owner, name, seeded.itemIds[name])
  // An item in no box follows the root collection audience: the friend's root is private (the default).
  const friendSeeded = await seedCollection(world, friend, { rootItems: [{ name: "FriendRoot", photos: 1 }] })
  await photosFor(friend, "FriendRoot", friendSeeded.itemIds.FriendRoot)

  // A registered asset that is being collected is never signed.
  const goingAsset = await insertAsset(owner, "item-photos")
  photoIds["PubItem:deleting"] = await insertPhoto(
    seeded.itemIds.PubItem,
    "https://example.invalid/d.jpg",
    goingAsset.path,
    goingAsset.id
  )
  await world.pg.query("UPDATE public.media_assets SET state = 'deleting' WHERE id = $1", [goingAsset.id])

  // An owner whose public access is disabled publishes nothing.
  const other = await seedCollection(world, disabled, {
    boxes: [{ name: "DisabledBox", items: [{ name: "DisabledItem", photos: 0 }] }],
  })
  const disabledAsset = await insertAsset(disabled, "item-photos")
  disabledPhoto = await insertPhoto(
    other.itemIds.DisabledItem,
    "https://example.invalid/x.jpg",
    disabledAsset.path,
    disabledAsset.id
  )
  await world.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [disabled])

  await setAvatar(owner)
  await setAvatar(disabled)
  await setAvatar(friend)

  const [low, high] = [owner, friend].sort()
  await world.pg.query(
    "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $1, 'accepted', timezone('utc', now()))",
    [low, high]
  )
  // A friend who is also blocked stays out.
  const [low2, high2] = [owner, blockedByOwner].sort()
  await world.pg.query(
    "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $1, 'accepted', timezone('utc', now()))",
    [low2, high2]
  )
  await world.pg.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($3, $1)", [
    owner,
    blockedByOwner,
    blocksOwner,
  ])

  await world.syncGraph()
})

afterAll(async () => {
  await cleanupMediaWorld(world)
})

async function both(name: string, args: Record<string, unknown>) {
  const sql = await world.service.rpc(name, args)
  const graph = await callGraphRpc(name, args)
  return { sql, graph }
}

function code(result: { data: unknown }): string {
  const envelope = result.data as { ok?: boolean; data?: { kind?: string }; error?: { code?: string } } | null
  return envelope?.ok ? `ok:${envelope.data?.kind}` : `fail:${envelope?.error?.code}`
}

describe("media_authorize_reference on neo4j", () => {
  const viewers = () => ({
    guest: null,
    owner,
    friend,
    stranger,
    blockedByOwner,
    blocksOwner,
  })

  it("answers every photo exactly as the SQL function does, for every viewer", async () => {
    const seen: Record<string, string> = {}
    const ids = { ...photoIds, disabled: disabledPhoto, unknown: randomUUID() }
    for (const [viewerName, viewerId] of Object.entries(viewers())) {
      for (const [photoName, photoId] of Object.entries(ids)) {
        const args = { p_kind: "photo", p_reference_id: photoId, p_viewer_id: viewerId }
        const { sql, graph } = await both("media_authorize_reference", args)
        expect(sql.error, `${viewerName} ${photoName}`).toBeNull()
        expect(graph.error, `${viewerName} ${photoName}`).toBeNull()
        expect(graph.data, `${viewerName} ${photoName}`).toEqual(sql.data)
        seen[`${viewerName} ${photoName}`] = code(graph)
      }
    }
    // The comparison is not vacuous: the fixture reaches every rule.
    expect(seen["guest PubItem:registered"]).toBe("ok:uploaded")
    expect(seen["guest PubItem:external"]).toBe("ok:external")
    expect(seen["guest PubItem:legacy"]).toBe("fail:not_found")
    expect(seen["guest PubItem:deleting"]).toBe("fail:not_found")
    expect(seen["guest FriendsItem:registered"]).toBe("fail:not_found")
    expect(seen["friend FriendsItem:registered"]).toBe("ok:uploaded")
    expect(seen["owner FriendsItem:registered"]).toBe("ok:uploaded")
    expect(seen["stranger FriendsItem:registered"]).toBe("fail:not_found")
    expect(seen["owner PrivItem:registered"]).toBe("fail:not_found")
    expect(seen["guest RootItem:registered"]).toBe("ok:uploaded")
    expect(seen["guest FriendRoot:external"]).toBe("fail:not_found")
    expect(seen["owner FriendRoot:external"]).toBe("fail:not_found")
    expect(seen["guest PubWish:registered"]).toBe("ok:uploaded")
    expect(seen["friend FriendsWish:external"]).toBe("ok:external")
    expect(seen["stranger FriendsWish:external"]).toBe("fail:not_found")
    expect(seen["guest RootWish:registered"]).toBe("ok:uploaded")
    expect(seen["guest DetachedPrivWish:registered"]).toBe("fail:not_found")
    expect(seen["blockedByOwner PubItem:registered"]).toBe("fail:not_found")
    expect(seen["blockedByOwner FriendsItem:registered"]).toBe("fail:not_found")
    expect(seen["blocksOwner PubItem:registered"]).toBe("fail:not_found")
    expect(seen["guest disabled"]).toBe("fail:not_found")
  })

  it("answers avatars exactly as the SQL function does", async () => {
    const seen: Record<string, string> = {}
    const avatars = { owner, friend, disabled, stranger, unknown: randomUUID() }
    for (const [viewerName, viewerId] of Object.entries(viewers())) {
      for (const [avatarName, avatarId] of Object.entries(avatars)) {
        const { sql, graph } = await both("media_authorize_reference", {
          p_kind: "avatar",
          p_reference_id: avatarId,
          p_viewer_id: viewerId,
        })
        expect(graph.error).toBeNull()
        expect(graph.data, `${viewerName} ${avatarName}`).toEqual(sql.data)
        seen[`${viewerName} ${avatarName}`] = code(graph)
      }
    }
    expect(seen["guest owner"]).toBe("ok:uploaded")
    expect(seen["blockedByOwner owner"]).toBe("fail:not_found")
    expect(seen["blocksOwner owner"]).toBe("fail:not_found")
    expect(seen["guest disabled"]).toBe("fail:not_found")
    expect(seen["guest stranger"]).toBe("fail:not_found")
  })

  it("rejects bad input the same way", async () => {
    for (const args of [
      { p_kind: "video", p_reference_id: photoIds["PubItem:registered"], p_viewer_id: null },
      { p_kind: null, p_reference_id: photoIds["PubItem:registered"], p_viewer_id: null },
      { p_kind: "photo", p_reference_id: null, p_viewer_id: null },
    ]) {
      const { sql, graph } = await both("media_authorize_reference", args)
      expect(graph.data).toEqual(sql.data)
      expect(code(graph)).toBe("fail:invalid_input")
    }
    for (const args of [
      { p_kind: "photo", p_reference_id: "not-a-uuid", p_viewer_id: null },
      { p_kind: "photo", p_reference_id: photoIds["PubItem:registered"], p_viewer_id: "nope" },
    ]) {
      const { sql, graph } = await both("media_authorize_reference", args)
      expect(sql.data).toBeNull()
      expect(sql.error).not.toBeNull()
      expect(graph.data).toBeNull()
      expect(graph.error).not.toBeNull()
    }
  })

  it("finds the photo in the graph when Postgres has no row for it (neo4j mode)", async () => {
    const asset = await insertAsset(owner, "item-photos")
    const photoId = await insertPhoto(seeded.itemIds.PubItem, "https://example.invalid/g.jpg", asset.path, asset.id)
    await world.syncGraph()
    await world.pg.query("DELETE FROM public.photos WHERE id = $1", [photoId])
    const args = { p_kind: "photo", p_reference_id: photoId, p_viewer_id: null }
    const { sql, graph } = await both("media_authorize_reference", args)
    expect(code(sql)).toBe("fail:not_found")
    expect(graph.data).toEqual({
      ok: true,
      data: {
        kind: "uploaded",
        referenceId: photoId,
        bucket: "item-photos",
        objectPath: asset.path,
        mime: "image/jpeg",
        externalUrl: null,
      },
    })
    const owned = await callGraphRpc("media_authorize_owner_reference", {
      p_kind: "photo",
      p_reference_id: photoId,
      p_actor_id: owner,
    })
    expect(code(owned)).toBe("ok:uploaded")
  })

  it("accepts upper-case ids as Postgres does", async () => {
    const args = {
      p_kind: "photo",
      p_reference_id: photoIds["PubItem:registered"].toUpperCase(),
      p_viewer_id: friend.toUpperCase(),
    }
    const { sql, graph } = await both("media_authorize_reference", args)
    expect(graph.data).toEqual(sql.data)
    expect(code(graph)).toBe("ok:uploaded")
  })
})

describe("media_authorize_owner_reference on neo4j", () => {
  it("answers every photo and avatar exactly as the SQL function does, for every actor", async () => {
    const seen: Record<string, string> = {}
    const ids = { ...photoIds, disabled: disabledPhoto, unknown: randomUUID() }
    const actors = { owner, friend, stranger, disabled }
    for (const [actorName, actorId] of Object.entries(actors)) {
      for (const [photoName, photoId] of Object.entries(ids)) {
        const args = { p_kind: "photo", p_reference_id: photoId, p_actor_id: actorId }
        const { sql, graph } = await both("media_authorize_owner_reference", args)
        expect(graph.error).toBeNull()
        expect(graph.data, `${actorName} ${photoName}`).toEqual(sql.data)
        seen[`${actorName} ${photoName}`] = code(graph)
      }
      for (const [avatarName, avatarId] of Object.entries({ owner, friend, disabled })) {
        const args = { p_kind: "avatar", p_reference_id: avatarId, p_actor_id: actorId }
        const { sql, graph } = await both("media_authorize_owner_reference", args)
        expect(graph.data, `${actorName} avatar ${avatarName}`).toEqual(sql.data)
        seen[`${actorName} avatar ${avatarName}`] = code(graph)
      }
    }
    expect(seen["owner PrivItem:registered"]).toBe("ok:uploaded")
    expect(seen["owner RootItem:external"]).toBe("ok:external")
    expect(seen["owner PubItem:legacy"]).toBe("fail:not_found")
    expect(seen["owner PubItem:deleting"]).toBe("fail:not_found")
    expect(seen["friend PubItem:registered"]).toBe("fail:not_found")
    expect(seen["disabled disabled"]).toBe("ok:uploaded")
    expect(seen["owner avatar owner"]).toBe("ok:uploaded")
    expect(seen["owner avatar friend"]).toBe("fail:not_found")
  })

  it("rejects missing actors and bad input the same way", async () => {
    for (const args of [
      { p_kind: "photo", p_reference_id: photoIds["PubItem:registered"], p_actor_id: null },
      { p_kind: "video", p_reference_id: photoIds["PubItem:registered"], p_actor_id: owner },
      { p_kind: "photo", p_reference_id: null, p_actor_id: owner },
    ]) {
      const { sql, graph } = await both("media_authorize_owner_reference", args)
      expect(graph.data).toEqual(sql.data)
    }
    const { sql, graph } = await both("media_authorize_owner_reference", {
      p_kind: "photo",
      p_reference_id: "x",
      p_actor_id: owner,
    })
    expect(sql.error).not.toBeNull()
    expect(graph.error).not.toBeNull()
  })
})
