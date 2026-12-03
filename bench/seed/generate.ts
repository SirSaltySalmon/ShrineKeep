import { createHash } from "node:crypto"
import type { PoolClient } from "pg"

/**
 * Deterministic synthetic collections for the benchmark. The same scale always
 * produces the same ids and rows, so results are comparable between runs and
 * scenario authors can rely on the shape:
 *
 * - one "focus" user per scale who owns the big collection;
 * - a tree of boxes with one chain that reaches the full depth;
 * - items spread over the boxes (about 2% at the root), plus wishlist items;
 * - tags, photos and value history on the items;
 * - friends with small collections, friendships among them, a few pending
 *   requests and blocks;
 * - audiences that narrow down the tree and never widen, as the triggers enforce.
 */
export const SCALES = {
  s: { boxes: 60, depth: 4, items: 1_000, tags: 12, friends: 20 },
  m: { boxes: 800, depth: 8, items: 20_000, tags: 30, friends: 100 },
  l: { boxes: 6_000, depth: 12, items: 150_000, tags: 60, friends: 300 },
} as const
export type ScaleName = keyof typeof SCALES
export const SCALE_NAMES = Object.keys(SCALES) as ScaleName[]

/** A stable UUID derived from a label. */
export function benchId(label: string): string {
  const hex = createHash("sha1").update(`shrinekeep-bench:${label}`).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function focusUserId(scale: ScaleName): string {
  return benchId(`${scale}:focus`)
}

export function friendUserIds(scale: ScaleName): string[] {
  const ids: string[] = []
  for (let index = 0; index < SCALES[scale].friends; index++) ids.push(benchId(`${scale}:friend:${index}`))
  return ids
}

/** A few users with no relationship to the focus user, and some who block or are blocked. */
export function strangerUserIds(scale: ScaleName): string[] {
  const ids: string[] = []
  for (let index = 0; index < 6; index++) ids.push(benchId(`${scale}:stranger:${index}`))
  return ids
}

export function allUserIds(scale: ScaleName): string[] {
  return [focusUserId(scale)].concat(friendUserIds(scale), strangerUserIds(scale))
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const AUDIENCES = ["private", "friends", "public"] as const
const ADJECTIVES = [
  "Vintage",
  "Rare",
  "Signed",
  "Mint",
  "Sealed",
  "Limited",
  "Graded",
  "Foil",
  "Holo",
  "Classic",
  "Promo",
  "First",
  "Lost",
  "Golden",
  "Silver",
  "Tiny",
  "Giant",
  "Shiny",
  "Faded",
  "Boxed",
]
const NOUNS = [
  "Card",
  "Figure",
  "Coin",
  "Stamp",
  "Comic",
  "Poster",
  "Vinyl",
  "Plush",
  "Pin",
  "Keychain",
  "Model",
  "Print",
  "Booster",
  "Statue",
  "Badge",
  "Ticket",
  "Cartridge",
  "Dice",
  "Token",
  "Medal",
]
const COLORS = ["red", "orange", "yellow", "green", "blue", "indigo", "violet"]

interface BoxRow {
  id: string
  user_id: string
  parent_box_id: string | null
  name: string
  description: string | null
  position: number
  depth: number
  collection_rank: number
  wishlist_rank: number
  share_financials: boolean
}

/** Insert rows with one round trip per chunk, via unnest over typed arrays. */
async function bulkInsert(
  client: PoolClient,
  table: string,
  columns: { name: string; type: string }[],
  rows: unknown[][],
  chunkSize = 10_000
): Promise<void> {
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize)
    const arrays = columns.map((_, columnIndex) => chunk.map((row) => row[columnIndex]))
    const select = columns.map((column, index) => `$${index + 1}::${column.type}[]`).join(", ")
    await client.query(
      `INSERT INTO ${table} (${columns.map((column) => column.name).join(", ")}) SELECT * FROM unnest(${select})`,
      arrays
    )
  }
}

function buildBoxTree(userId: string, label: string, count: number, depth: number, random: () => number): BoxRow[] {
  const boxes: BoxRow[] = []
  const childCount: Record<string, number> = {}
  let rootCount = 0
  const add = (parent: BoxRow | null) => {
    const index = boxes.length
    const position = parent ? (childCount[parent.id] = (childCount[parent.id] ?? 0) + 1) - 1 : rootCount++
    // Audiences never widen going down: usually inherit, sometimes narrow by one step.
    const parentCollection = parent ? parent.collection_rank : 2
    const parentWishlist = parent ? parent.wishlist_rank : 2
    const box: BoxRow = {
      id: benchId(`${label}:box:${index}`),
      user_id: userId,
      parent_box_id: parent ? parent.id : null,
      name: `${ADJECTIVES[index % ADJECTIVES.length]} shelf ${index}`,
      description: index % 4 === 0 ? `Shelf number ${index}` : null,
      position,
      depth: parent ? parent.depth + 1 : 1,
      collection_rank: random() < 0.85 ? parentCollection : Math.max(0, parentCollection - 1),
      wishlist_rank: random() < 0.85 ? parentWishlist : Math.max(0, parentWishlist - 1),
      share_financials: random() < 0.5,
    }
    boxes.push(box)
    return box
  }
  // One chain down to the full depth, so depth-sensitive scenarios have a target.
  let tail: BoxRow | null = null
  for (let level = 0; level < Math.min(depth, count); level++) tail = add(tail)
  while (boxes.length < count) {
    if (random() < 0.08) {
      add(null)
      continue
    }
    const parent = boxes[Math.floor(random() * boxes.length)]
    if (parent.depth >= depth) continue
    add(parent)
  }
  return boxes
}

export interface GeneratedCounts {
  users: number
  boxes: number
  items: number
  tags: number
  itemTags: number
  photos: number
  valuePoints: number
  friendships: number
}

/** Remove a scale's users and everything they own. Triggers are off, so each table is cleared explicitly. */
export async function deleteScale(client: PoolClient, scale: ScaleName): Promise<void> {
  const ids = allUserIds(scale)
  const param = [ids]
  await client.query("SET session_replication_role = replica")
  try {
    const items = "SELECT id FROM public.items WHERE user_id = ANY($1::uuid[])"
    await client.query(`DELETE FROM public.value_history WHERE item_id IN (${items})`, param)
    await client.query(`DELETE FROM public.photos WHERE item_id IN (${items})`, param)
    await client.query(`DELETE FROM public.item_tags WHERE item_id IN (${items})`, param)
    await client.query("DELETE FROM public.items WHERE user_id = ANY($1::uuid[])", param)
    await client.query("DELETE FROM public.tags WHERE user_id = ANY($1::uuid[])", param)
    await client.query("DELETE FROM public.boxes WHERE user_id = ANY($1::uuid[])", param)
    await client.query(
      "DELETE FROM public.social_notifications WHERE recipient_id = ANY($1::uuid[]) OR actor_id = ANY($1::uuid[])",
      param
    )
    await client.query(
      "DELETE FROM public.social_friendships WHERE user_low = ANY($1::uuid[]) OR user_high = ANY($1::uuid[])",
      param
    )
    await client.query(
      "DELETE FROM public.user_blocks WHERE blocker_id = ANY($1::uuid[]) OR blocked_id = ANY($1::uuid[])",
      param
    )
    await client.query("DELETE FROM public.public_profiles WHERE user_id = ANY($1::uuid[])", param)
    await client.query("DELETE FROM public.user_settings WHERE user_id = ANY($1::uuid[])", param)
    await client.query("DELETE FROM public.users WHERE id = ANY($1::uuid[])", param)
    await client.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", param)
  } finally {
    await client.query("SET session_replication_role = DEFAULT")
  }
}

export async function generateScale(
  client: PoolClient,
  scale: ScaleName,
  log: (message: string) => void = () => {}
): Promise<GeneratedCounts> {
  const config = SCALES[scale]
  const random = mulberry32(scale.charCodeAt(0) * 7919)
  const focus = focusUserId(scale)
  const friends = friendUserIds(scale)
  const strangers = strangerUserIds(scale)
  const everyone = allUserIds(scale)
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000

  await deleteScale(client, scale)

  // Users go through the auth trigger, as at signup, so profile and settings rows exist.
  for (let index = 0; index < everyone.length; index++) {
    const id = everyone[index]
    const kind = id === focus ? "focus" : index <= friends.length ? "friend" : "stranger"
    await client.query("INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, $3)", [
      id,
      `${id}@bench.local`,
      JSON.stringify({
        username: `bench_${scale}_${kind}_${index}`,
        name: `Bench ${scale.toUpperCase()} ${kind} ${index}`,
      }),
    ])
  }
  await client.query(
    `UPDATE public.user_settings
     SET root_collection_visibility = 'public', root_wishlist_visibility = 'public', root_share_financials = true
     WHERE user_id = ANY($1::uuid[])`,
    [everyone]
  )

  // Bulk rows skip the per-row triggers; the generator keeps the invariants itself.
  await client.query("SET session_replication_role = replica")
  const counts: GeneratedCounts = {
    users: everyone.length,
    boxes: 0,
    items: 0,
    tags: 0,
    itemTags: 0,
    photos: 0,
    valuePoints: 0,
    friendships: 0,
  }
  try {
    const owners: { id: string; label: string; boxes: number; depth: number; items: number; tags: number }[] = [
      {
        id: focus,
        label: `${scale}:focus`,
        boxes: config.boxes,
        depth: config.depth,
        items: config.items,
        tags: config.tags,
      },
    ]
    friends.forEach((id, index) =>
      owners.push({ id, label: `${scale}:friend:${index}`, boxes: 3, depth: 2, items: 20, tags: 3 })
    )

    for (const owner of owners) {
      const boxes = buildBoxTree(owner.id, owner.label, owner.boxes, owner.depth, random)
      await bulkInsert(
        client,
        "public.boxes",
        [
          { name: "id", type: "uuid" },
          { name: "user_id", type: "uuid" },
          { name: "parent_box_id", type: "uuid" },
          { name: "name", type: "text" },
          { name: "description", type: "text" },
          { name: "position", type: "int" },
          { name: "collection_visibility", type: "public.sharing_audience" },
          { name: "wishlist_visibility", type: "public.sharing_audience" },
          { name: "share_financials", type: "bool" },
        ],
        boxes.map((box) => [
          box.id,
          box.user_id,
          box.parent_box_id,
          box.name,
          box.description,
          box.position,
          AUDIENCES[box.collection_rank],
          AUDIENCES[box.wishlist_rank],
          box.share_financials,
        ])
      )
      counts.boxes += boxes.length

      const tagIds: string[] = []
      const tagRows: unknown[][] = []
      for (let index = 0; index < owner.tags; index++) {
        const id = benchId(`${owner.label}:tag:${index}`)
        tagIds.push(id)
        tagRows.push([id, owner.id, `tag-${String(index).padStart(2, "0")}`, COLORS[index % COLORS.length]])
      }
      await bulkInsert(
        client,
        "public.tags",
        [
          { name: "id", type: "uuid" },
          { name: "user_id", type: "uuid" },
          { name: "name", type: "text" },
          { name: "color", type: "text" },
        ],
        tagRows
      )
      counts.tags += tagRows.length

      const wishlistCount = Math.round(owner.items * 0.05)
      const itemRows: unknown[][] = []
      const itemTagRows: unknown[][] = []
      const photoRows: unknown[][] = []
      const valueRows: unknown[][] = []
      const positionInBox: Record<string, number> = {}
      for (let index = 0; index < owner.items + wishlistCount; index++) {
        const id = benchId(`${owner.label}:item:${index}`)
        const wishlist = index >= owner.items
        // Every box on the deep chain gets at least one item; about 2% of owned items sit at the root.
        const box =
          !wishlist && index < Math.min(owner.depth, boxes.length)
            ? boxes[index]
            : random() < (wishlist ? 0.2 : 0.02)
              ? null
              : boxes[Math.floor(random() * boxes.length)]
        const key = box ? box.id : "root"
        const position = (positionInBox[key] = (positionInBox[key] ?? 0) + 1) - 1
        const currentValue = Math.round((1 + random() * 1999) * 100) / 100
        const acquiredAt = now - Math.floor(random() * 6 * 365) * day
        const acquisitionPrice = Math.round(currentValue * (0.4 + random() * 0.8) * 100) / 100
        itemRows.push([
          id,
          owner.id,
          wishlist ? null : box ? box.id : null,
          wishlist && box ? box.id : null,
          `${ADJECTIVES[Math.floor(random() * ADJECTIVES.length)]} ${NOUNS[Math.floor(random() * NOUNS.length)]} ${index}`,
          random() < 0.3 ? `Notes about piece ${index}, kept in good condition` : null,
          wishlist ? null : currentValue,
          wishlist ? null : new Date(acquiredAt).toISOString().slice(0, 10),
          wishlist ? null : acquisitionPrice,
          wishlist,
          wishlist ? currentValue : null,
          position,
        ])
        const tagCount = Math.floor(random() * 4)
        const used: Record<string, boolean> = {}
        for (let t = 0; t < tagCount; t++) {
          const tagId = tagIds[Math.floor(random() * tagIds.length)]
          if (used[tagId]) continue
          used[tagId] = true
          itemTagRows.push([id, tagId])
        }
        const photoCount = random() < 0.6 ? 1 : random() < 0.4 ? 2 : 0
        for (let p = 0; p < photoCount; p++) {
          photoRows.push([
            benchId(`${owner.label}:photo:${index}:${p}`),
            id,
            `https://example.invalid/${id}/${p}.jpg`,
            `${owner.id}/items/${id}-${p}.jpg`,
            p === 0,
          ])
        }
        if (!wishlist) {
          // Value history from the acquisition date to now, ending at the current value.
          const points = 1 + Math.floor(random() * 5)
          for (let v = 0; v < points; v++) {
            const at =
              acquiredAt + Math.floor(((now - acquiredAt) * (v + 1)) / points) - Math.floor(random() * 3600) * 1000
            const value = v === points - 1 ? currentValue : Math.round(currentValue * (0.5 + random()) * 100) / 100
            valueRows.push([benchId(`${owner.label}:value:${index}:${v}`), id, value, new Date(at).toISOString()])
          }
        }
      }
      await bulkInsert(
        client,
        "public.items",
        [
          { name: "id", type: "uuid" },
          { name: "user_id", type: "uuid" },
          { name: "box_id", type: "uuid" },
          { name: "wishlist_target_box_id", type: "uuid" },
          { name: "name", type: "text" },
          { name: "description", type: "text" },
          { name: "current_value", type: "numeric" },
          { name: "acquisition_date", type: "date" },
          { name: "acquisition_price", type: "numeric" },
          { name: "is_wishlist", type: "bool" },
          { name: "expected_price", type: "numeric" },
          { name: "position", type: "int" },
        ],
        itemRows
      )
      await bulkInsert(
        client,
        "public.item_tags",
        [
          { name: "item_id", type: "uuid" },
          { name: "tag_id", type: "uuid" },
        ],
        itemTagRows
      )
      await bulkInsert(
        client,
        "public.photos",
        [
          { name: "id", type: "uuid" },
          { name: "item_id", type: "uuid" },
          { name: "url", type: "text" },
          { name: "storage_path", type: "text" },
          { name: "is_thumbnail", type: "bool" },
        ],
        photoRows
      )
      await bulkInsert(
        client,
        "public.value_history",
        [
          { name: "id", type: "uuid" },
          { name: "item_id", type: "uuid" },
          { name: "value", type: "numeric" },
          { name: "recorded_at", type: "timestamptz" },
        ],
        valueRows
      )
      counts.items += itemRows.length
      counts.itemTags += itemTagRows.length
      counts.photos += photoRows.length
      counts.valuePoints += valueRows.length
      if (owner.id === focus)
        log(`focus collection: ${boxes.length} boxes, ${itemRows.length} items, ${valueRows.length} value points`)
    }

    // Friendships: the focus user with every friend, plus a ring among friends for friends-of-friends.
    const pairs: Record<string, boolean> = {}
    const friendshipRows: unknown[][] = []
    const addFriendship = (
      a: string,
      b: string,
      status: "accepted" | "pending",
      requestedBy: string,
      index: number
    ) => {
      if (a === b) return
      const low = a < b ? a : b
      const high = a < b ? b : a
      if (pairs[`${low}:${high}`]) return
      pairs[`${low}:${high}`] = true
      const createdMs = now - (400 - (index % 400)) * day
      // Accepted a day after the request: the table requires accepted_at >= created_at.
      friendshipRows.push([
        low,
        high,
        requestedBy,
        status,
        status === "accepted" ? new Date(createdMs + day).toISOString() : null,
        new Date(createdMs).toISOString(),
      ])
    }
    friends.forEach((friend, index) =>
      addFriendship(focus, friend, "accepted", index % 2 === 0 ? focus : friend, index)
    )
    friends.forEach((friend, index) => {
      for (let step = 1; step <= 4; step++)
        addFriendship(friend, friends[(index + step * 3) % friends.length], "accepted", friend, index + step)
    })
    // Strangers 0-2 have asked the focus user; 3 is blocked by the focus user; 4 blocks the focus user; 5 is unrelated.
    for (let index = 0; index < 3; index++) addFriendship(strangers[index], focus, "pending", strangers[index], index)
    await bulkInsert(
      client,
      "public.social_friendships",
      [
        { name: "user_low", type: "uuid" },
        { name: "user_high", type: "uuid" },
        { name: "requested_by", type: "uuid" },
        { name: "status", type: "text" },
        { name: "accepted_at", type: "timestamptz" },
        { name: "created_at", type: "timestamptz" },
      ],
      friendshipRows
    )
    counts.friendships = friendshipRows.length
    await bulkInsert(
      client,
      "public.user_blocks",
      [
        { name: "blocker_id", type: "uuid" },
        { name: "blocked_id", type: "uuid" },
      ],
      [
        [focus, strangers[3]],
        [strangers[4], focus],
      ]
    )
  } finally {
    await client.query("SET session_replication_role = DEFAULT")
  }

  // The generator bypassed the triggers; prove it kept the audience ceiling they enforce.
  const violations = await client.query(
    `SELECT count(*)::int AS n FROM public.boxes child JOIN public.boxes parent ON parent.id = child.parent_box_id
     WHERE child.user_id = ANY($1::uuid[])
       AND (child.collection_visibility > parent.collection_visibility OR child.wishlist_visibility > parent.wishlist_visibility)`,
    [everyone]
  )
  if (violations.rows[0].n !== 0)
    throw new Error(`generated data breaks the audience ceiling in ${violations.rows[0].n} boxes`)
  return counts
}
