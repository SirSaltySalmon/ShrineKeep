import { randomUUID } from "node:crypto"
import { expect } from "vitest"
import {
  createParityWorld,
  seedCollection,
  type BoxSpec,
  type ItemSpec,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import { callGraphRpc } from "@/lib/data/rpc"

/**
 * Shared fixture for the public-read differential tests
 * (`sharing_read_*.graph.test.ts`, `sharing_resolve_wishlist_token.graph.test.ts`).
 * Test support only: nothing in the app imports it.
 *
 * World A (5 users): `owner` has a collection mixing public, friends and
 * private boxes at several depths, boxes with and without `share_financials`,
 * root items, wishlist items with and without targets, detached ones, and more
 * than 21 children, items, wishlist items and photos so every surface pages.
 * Viewers: guest, the owner, an accepted friend, a stranger with a pending
 * request to the owner, a user the owner blocked, a user who blocked the owner.
 *
 * World B (3 users): an owner with `public_access_disabled_at` set, a sandbox
 * owner (both unpublishable, both with public content), and an owner whose
 * root collection is `friends` only.
 */

type Audience = "private" | "friends" | "public"

export interface PublicFixture {
  world: ParityWorld
  extra: ParityWorld
  ownerId: string
  seeded: SeededCollection
  /** Viewer label to viewer id (null for the guest). */
  viewers: Record<string, string | null>
  token: string
  disabledOwnerId: string
  sandboxOwnerId: string
  friendsRootOwnerId: string
  friendsRootSeed: SeededCollection
  disabledSeed: SeededCollection
  /** Every box id of the owner, by name. */
  boxIds: Record<string, string>
  /** Owned item ids and wishlist item ids of the owner. */
  ownedItemIds: string[]
  wishlistItemIds: string[]
  /** The owned item with more than 21 photos. */
  photoItemId: string
  cleanup(): Promise<void>
}

const range = (count: number) => Array.from({ length: count }, (_, index) => index)

function ownedItems(prefix: string, count: number, photos = 0): ItemSpec[] {
  return range(count).map((index) => ({
    name: `${prefix} ${index}`,
    description: index % 2 === 0 ? `About ${prefix} ${index}` : undefined,
    current_value: index % 3 === 0 ? undefined : 10 + index + 0.25,
    acquisition_price: index % 4 === 0 ? undefined : 5 + index,
    acquisition_date: index % 5 === 0 ? undefined : `2026-0${1 + (index % 9)}-1${index % 9}`,
    photos: index < 3 ? photos : 0,
  }))
}

function wishItems(prefix: string, count: number): ItemSpec[] {
  return range(count).map((index) => ({
    name: `${prefix} ${index}`,
    is_wishlist: true,
    expected_price: index % 2 === 0 ? 30 + index : undefined,
    photos: index === 1 ? 2 : 0,
  }))
}

const OWNER_SPEC: { boxes: BoxSpec[]; rootItems: ItemSpec[] } = {
  boxes: [
    {
      name: "Shelf",
      description: "Public shelf",
      items: [...ownedItems("Shelf item", 25, 1), ...wishItems("Shelf wish", 2)],
      children: range(34).map((index) => ({
        name: `Shelf child ${index}`,
        items: index === 0 ? ownedItems("Child item", 3, 1) : index === 1 ? wishItems("Child wish", 1) : [],
        children:
          index === 0
            ? [
                { name: "Deep friends", children: [{ name: "Deeper friends" }, { name: "Deeper private" }] },
                { name: "Deep private" },
              ]
            : index === 1
              ? [{ name: "Under friends" }]
              : [],
      })),
    },
    {
      name: "Friends room",
      items: [...ownedItems("Room item", 3, 2), ...wishItems("Room wish", 2)],
      children: [{ name: "Friends nested", items: ownedItems("Nested item", 2) }],
    },
    {
      name: "Vault",
      items: [...ownedItems("Vault item", 2, 1), ...wishItems("Vault wish", 1)],
      children: [{ name: "Vault inner", items: ownedItems("Inner item", 1) }],
    },
  ],
  rootItems: [
    { name: "Root photos", current_value: 99.5, acquisition_price: 40, acquisition_date: "2025-12-31", photos: 23 },
    ...ownedItems("Root item", 23, 1),
    ...wishItems("Root wish", 24),
  ],
}

/** Box audiences, parents before children (the write-time ceiling rejects a box wider than its container). */
function ownerAudiences(): [box: string, collection: Audience, wishlist: Audience, share: boolean][] {
  const list: [string, Audience, Audience, boolean][] = [
    ["Shelf", "public", "public", true],
    ["Friends room", "friends", "friends", false],
    ["Friends nested", "friends", "friends", true],
    ["Vault", "private", "private", true],
    ["Vault inner", "private", "private", false],
  ]
  const cycle: Audience[] = ["public", "friends", "private"]
  for (const index of range(34)) {
    const collection: Audience = index % 6 === 1 ? "friends" : index % 6 === 4 ? "private" : "public"
    list.push([`Shelf child ${index}`, collection, cycle[(index + 1) % 3], index % 2 === 0])
  }
  list.push(["Deep friends", "friends", "friends", false])
  list.push(["Deeper friends", "friends", "private", true])
  list.push(["Deeper private", "private", "private", false])
  list.push(["Deep private", "private", "private", false])
  list.push(["Under friends", "friends", "private", false])
  return list
}

async function setRoot(world: ParityWorld, userId: string, collection: Audience, wishlist: Audience, share: boolean) {
  await world.pg.query(
    `UPDATE public.user_settings
        SET root_collection_visibility = $2, root_wishlist_visibility = $3, root_share_financials = $4
      WHERE user_id = $1`,
    [userId, collection, wishlist, share]
  )
}

async function applyAudiences(
  world: ParityWorld,
  seeded: SeededCollection,
  list: [string, Audience, Audience, boolean][]
) {
  for (const [box, collection, wishlist, share] of list) {
    await world.pg.query(
      "UPDATE public.boxes SET collection_visibility = $2, wishlist_visibility = $3, share_financials = $4 WHERE id = $1",
      [seeded.boxIds[box], collection, wishlist, share]
    )
  }
}

export async function buildPublicFixture(): Promise<PublicFixture> {
  const world = await createParityWorld({ users: 5 })
  const extra = await createParityWorld({ users: 3 })
  const [owner, friend, stranger, blockedByOwner, blockerOfOwner] = world.users.map((user) => user.id)
  const db = world.pg

  // Owner: profile, shared style, share link.
  const token = `tok_${randomUUID().replace(/-/g, "")}`
  await db.query("UPDATE public.users SET name = $2, avatar_url = $3 WHERE id = $1", [
    owner,
    "  Owner Name  ",
    "  https://example.invalid/avatar.png ",
  ])
  await db.query(
    `INSERT INTO public.public_profiles (user_id, bio) VALUES ($1, 'Collector of things')
     ON CONFLICT (user_id) DO UPDATE SET bio = excluded.bio`,
    [owner]
  )
  await db.query(
    `UPDATE public.user_settings
        SET profile_share_style = true, color_scheme = $2::jsonb, header_font_family = 'Lora',
            body_font_family = 'Inter', border_radius = '1rem',
            wishlist_share_token = $3, wishlist_link_enabled = true
      WHERE user_id = $1`,
    [owner, JSON.stringify({ background: "0 0% 100%", primary: "220 90% 50%" }), token]
  )
  // A blank name falls back to Collector-<id>.
  await db.query("UPDATE public.users SET name = '   ' WHERE id = $1", [stranger])

  // Collection.
  await setRoot(world, owner, "public", "public", false)
  const seeded = await seedCollection(world, owner, OWNER_SPEC)
  await applyAudiences(world, seeded, ownerAudiences())
  const item = (name: string) => seeded.itemIds[name]
  // Detached wishlist items keep their own audience; the rest follow the root.
  await db.query("UPDATE public.items SET wishlist_detached_visibility = 'friends' WHERE id = ANY($1::uuid[])", [
    [item("Root wish 0"), item("Root wish 3")],
  ])
  await db.query("UPDATE public.items SET wishlist_detached_visibility = 'private' WHERE id = $1", [
    item("Root wish 1"),
  ])
  await db.query("UPDATE public.items SET wishlist_detached_visibility = 'public' WHERE id = $1", [item("Root wish 2")])
  // Ties and nulls in every sort key, so the id tie-breaks matter.
  await db.query("UPDATE public.items SET position = 7 WHERE id = ANY($1::uuid[])", [
    range(8).map((index) => item(`Shelf item ${index * 3}`)),
  ])
  await db.query("UPDATE public.items SET position = NULL WHERE id = ANY($1::uuid[])", [
    [item("Root item 4"), item("Root item 9"), item("Shelf item 1")],
  ])
  await db.query("UPDATE public.items SET position = 0 WHERE id = ANY($1::uuid[])", [
    [item("Root item 5"), item("Root item 6")],
  ])
  await db.query("UPDATE public.boxes SET position = 3 WHERE id = ANY($1::uuid[])", [
    range(6).map((index) => seeded.boxIds[`Shelf child ${index * 4}`]),
  ])
  await db.query("UPDATE public.boxes SET position = NULL WHERE id = $1", [seeded.boxIds["Shelf child 22"]])
  await db.query("UPDATE public.items SET created_at = '2026-06-01T12:00:00.123456Z' WHERE id = ANY($1::uuid[])", [
    range(8).map((index) => item(`Root wish ${index + 10}`)),
  ])
  await db.query(
    `UPDATE public.photos SET uploaded_at = '2026-05-01T08:00:00Z'
      WHERE item_id = $1 AND storage_path ~ '-(3|4|5|6|7|19|20|21|22)\\.jpg$'`,
    [item("Root photos")]
  )
  await db.query("UPDATE public.photos SET is_thumbnail = (storage_path ~ '-5\\.jpg$') WHERE item_id = $1", [
    item("Root photos"),
  ])

  // Relationships.
  await db.query(
    `INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at)
     VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $2, 'accepted', now())`,
    [owner, friend]
  )
  await db.query(
    `INSERT INTO public.social_friendships (user_low, user_high, requested_by, status)
     VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $2, 'pending')`,
    [owner, stranger]
  )
  // The blocked user was a friend before: the block must win.
  await db.query(
    `INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at)
     VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $1, 'accepted', now())`,
    [owner, blockedByOwner]
  )
  await db.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($3, $1)", [
    owner,
    blockedByOwner,
    blockerOfOwner,
  ])

  // World B: unpublishable owners and a friends-only root.
  const [disabledOwner, sandboxOwner, friendsRootOwner] = extra.users.map((user) => user.id)
  const simple = {
    boxes: [{ name: "Open box", items: [...ownedItems("Open item", 2, 1), ...wishItems("Open wish", 1)] }],
    rootItems: [...ownedItems("Loose", 2), ...wishItems("Loose wish", 1)],
  }
  const disabledSeed = await (async () => {
    await setRoot(extra, disabledOwner, "public", "public", true)
    const result = await seedCollection(extra, disabledOwner, simple)
    await applyAudiences(extra, result, [["Open box", "public", "public", true]])
    return result
  })()
  await setRoot(extra, sandboxOwner, "public", "public", true)
  const sandboxSeed = await seedCollection(extra, sandboxOwner, simple)
  await applyAudiences(extra, sandboxSeed, [["Open box", "public", "public", true]])
  await setRoot(extra, friendsRootOwner, "friends", "friends", true)
  const friendsRootSeed = await seedCollection(extra, friendsRootOwner, simple)
  await applyAudiences(extra, friendsRootSeed, [["Open box", "friends", "friends", true]])
  await extra.pg.query("UPDATE public.users SET public_access_disabled_at = now() WHERE id = $1", [disabledOwner])
  // protect_sandbox_columns keeps these columns unless the caller is service_role.
  const client = await extra.pg.connect()
  try {
    await client.query("BEGIN")
    await client.query(
      "SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true), set_config('request.jwt.claim.role', 'service_role', true)"
    )
    await client.query(
      "UPDATE public.users SET is_sandbox = true, sandbox_expires_at = now() + interval '1 day' WHERE id = $1",
      [sandboxOwner]
    )
    await client.query("COMMIT")
  } finally {
    client.release()
  }
  const sandboxCheck = await extra.pg.query("SELECT is_sandbox FROM public.users WHERE id = $1", [sandboxOwner])
  if (sandboxCheck.rows[0]?.is_sandbox !== true) throw new Error("fixture: could not make the sandbox owner")
  await extra.pg.query(
    "UPDATE public.user_settings SET wishlist_share_token = $2, wishlist_link_enabled = true WHERE user_id = $1",
    [disabledOwner, `tok_${randomUUID().replace(/-/g, "")}`]
  )

  await world.syncGraph()
  await extra.syncGraph()

  const items = await db.query(
    "SELECT id::text AS id, is_wishlist FROM public.items WHERE user_id = $1 ORDER BY name",
    [owner]
  )
  return {
    world,
    extra,
    ownerId: owner,
    seeded,
    viewers: { guest: null, owner, friend, stranger, blockedByOwner, blockerOfOwner },
    token,
    disabledOwnerId: disabledOwner,
    sandboxOwnerId: sandboxOwner,
    friendsRootOwnerId: friendsRootOwner,
    friendsRootSeed,
    disabledSeed,
    boxIds: seeded.boxIds,
    ownedItemIds: items.rows.filter((row) => !row.is_wishlist).map((row) => row.id as string),
    wishlistItemIds: items.rows.filter((row) => row.is_wishlist).map((row) => row.id as string),
    photoItemId: item("Root photos"),
    async cleanup() {
      await world.cleanup()
      await extra.cleanup()
    },
  }
}

/**
 * Call the real SQL function and the graph handler with the same arguments and
 * require the same answer: equal envelopes, or both failing at the argument
 * cast (PostgREST rejects the call before the function runs).
 */
export async function expectSameRpc(
  world: ParityWorld,
  name: string,
  args: Record<string, unknown>,
  label = ""
): Promise<any> {
  const sql = await world.service.rpc(name, args)
  const graph = await callGraphRpc(name, args)
  const where = `${name} ${label} ${JSON.stringify(args)}`
  if (sql.error) {
    expect(graph.error, `${where}: SQL failed with ${JSON.stringify(sql.error)}`).not.toBeNull()
    expect(graph.data, where).toBeNull()
    return null
  }
  expect(graph.error, `${where}: graph failed`).toBeNull()
  expect(graph.data, where).toEqual(sql.data)
  return sql.data
}

/**
 * Follow a surface page by page as the read core does (key of row 20 of 21,
 * the revision from the first page), comparing every page. Returns the
 * number of pages and rows seen.
 */
export async function expectSamePages(
  world: ParityWorld,
  name: string,
  args: Record<string, unknown>,
  rowsField: "rows" | "photos",
  keyArg: "p_after_key" | "p_photos_after_key",
  label = ""
): Promise<{ pages: number; rows: number }> {
  let current: Record<string, unknown> = { ...args }
  let pages = 0
  let rows = 0
  for (;;) {
    const data = await expectSameRpc(world, name, current, `${label} page ${pages + 1}`)
    pages++
    if (!data?.ok) return { pages, rows }
    const list = data.data[rowsField] as { key: unknown }[]
    rows += Math.min(list.length, 20)
    if (list.length <= 20) return { pages, rows }
    current = { ...args, [keyArg]: list[19].key, p_expected_revision: data.data.revision }
  }
}
