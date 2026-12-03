import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { callGraphRpc } from "@/lib/data/rpc"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

type Audience = "private" | "friends" | "public"

let world: ParityWorld
let owner: string
let friend: string
let stranger: string
let blockedByOwner: string
let blocksOwner: string
let seeded: SeededCollection
let otherSeeded: SeededCollection

/** The day `offset` days from today (UTC), as `YYYY-MM-DD`. */
function dayFromToday(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
}

async function setBox(id: string, collection: Audience, shareFinancials: boolean): Promise<void> {
  await world.pg.query("UPDATE public.boxes SET collection_visibility = $2, share_financials = $3 WHERE id = $1", [
    id,
    collection,
    shareFinancials,
  ])
}

async function setRoot(userId: string, collection: Audience, shareFinancials: boolean): Promise<void> {
  await world.pg.query(
    "UPDATE public.user_settings SET root_collection_visibility = $2, root_share_financials = $3 WHERE user_id = $1",
    [userId, collection, shareFinancials]
  )
}

type Args = { p_owner_id: unknown; p_viewer_id: unknown; p_box_id?: unknown; p_from?: unknown; p_to?: unknown }

/** Both backends on the same arguments. */
async function both(args: Args) {
  const [sql, graph] = await Promise.all([
    world.service.rpc("sharing_read_stats", args),
    callGraphRpc("sharing_read_stats", args),
  ])
  return { sql, graph }
}

async function expectSame(args: Args): Promise<unknown> {
  const { sql, graph } = await both(args)
  expect(sql.error, JSON.stringify(args)).toBeNull()
  expect(graph.error, JSON.stringify(args)).toBeNull()
  expect(graph.data, JSON.stringify(args)).toEqual(sql.data)
  return sql.data
}

beforeAll(async () => {
  world = await createParityWorld({ users: 5 })
  ;[owner, friend, stranger, blockedByOwner, blocksOwner] = world.users.map((user) => user.id)

  const [low, high] = [owner, friend].sort()
  await world.pg.query(
    "INSERT INTO public.social_friendships (user_low, user_high, requested_by, status, accepted_at) VALUES ($1, $2, $1, 'accepted', timezone('utc', now()))",
    [low, high]
  )
  await world.pg.query("INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($3, $1)", [
    owner,
    blockedByOwner,
    blocksOwner,
  ])

  // Root first: a box cannot be wider than its container.
  await setRoot(owner, "public", true)
  seeded = await seedCollection(world, owner, {
    boxes: [
      {
        name: "Shelf",
        items: [
          {
            name: "Coin",
            current_value: 10.5,
            acquisition_price: 8.25,
            acquisition_date: "2023-03-10",
            values: [
              { value: 9, recorded_at: "2023-04-01T23:30:00Z" },
              // 2024-01-31 in UTC, 2024-02-01 locally: the as-of day is the UTC one.
              { value: 9.75, recorded_at: "2024-02-01T00:30:00+02:00" },
              { value: 10.5, recorded_at: "2025-06-15T12:00:00Z" },
            ],
          },
          { name: "Stamp", current_value: 3.33, acquisition_price: 1.11, acquisition_date: "2024-11-20" },
          { name: "Shelf wish", is_wishlist: true, expected_price: 999 },
        ],
        children: [
          {
            name: "Drawer",
            items: [
              {
                name: "Ring",
                current_value: 99.99,
                acquisition_price: 50,
                acquisition_date: "2022-01-05",
                values: [
                  { value: 60, recorded_at: "2022-02-01T08:00:00Z" },
                  { value: 80.1, recorded_at: "2023-08-01T08:00:00Z" },
                  // Same instant: the SQL breaks the tie by id.
                  { value: 75, recorded_at: "2024-05-05T10:00:00Z" },
                  { value: 85, recorded_at: "2024-05-05T10:00:00Z" },
                ],
              },
            ],
            children: [
              {
                name: "Secret",
                items: [
                  { name: "Hidden", current_value: 1000, acquisition_price: 900, acquisition_date: "2021-01-01" },
                ],
                children: [{ name: "Below", items: [{ name: "Buried", current_value: 777, acquisition_price: 7 }] }],
              },
            ],
          },
          {
            name: "Ledger",
            items: [{ name: "Gem", current_value: 500, acquisition_price: 400, acquisition_date: "2020-01-01" }],
            children: [
              {
                name: "Pouch",
                items: [
                  {
                    name: "Pearl",
                    current_value: 12,
                    acquisition_price: 6,
                    acquisition_date: "2021-07-07",
                    values: [{ value: 11, recorded_at: "2021-08-01T00:00:00Z" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        name: "Vault",
        items: [{ name: "Gold", current_value: 2000, acquisition_price: 1500, acquisition_date: "2018-01-01" }],
      },
      {
        name: "Closet",
        items: [{ name: "Shoe", current_value: 40, acquisition_price: 30, acquisition_date: "2019-01-01" }],
        children: [
          {
            name: "Cubby",
            items: [
              {
                name: "Watch",
                current_value: 250.5,
                acquisition_price: 200,
                acquisition_date: "2020-02-29",
                values: [
                  { value: 210, recorded_at: "2020-03-01T00:00:00Z" },
                  { value: 240.25, recorded_at: "2025-12-31T23:59:59.999Z" },
                ],
              },
            ],
          },
        ],
      },
    ],
    rootItems: [
      { name: "Loose", current_value: 5, acquisition_price: 5, acquisition_date: "2019-05-05" },
      { name: "Ticket", values: [{ value: 2, recorded_at: "2026-01-01T00:00:00Z" }] },
      { name: "Root wish", is_wishlist: true, expected_price: 555 },
    ],
  })
  const box = seeded.boxIds
  await setBox(box.Shelf, "public", true)
  await setBox(box.Drawer, "friends", true)
  await setBox(box.Secret, "friends", true)
  await setBox(box.Below, "friends", true)
  // Narrowing Secret clamps Below to private as well.
  await setBox(box.Secret, "private", true)
  await setBox(box.Ledger, "public", false)
  await setBox(box.Pouch, "public", true)
  await setBox(box.Vault, "private", true)
  await setBox(box.Closet, "friends", false)
  await setBox(box.Cubby, "friends", true)
  // A visible box under a hidden one (legacy data the triggers no longer allow): reached by neither backend.
  const client = await world.pg.connect()
  try {
    await client.query("SET session_replication_role = replica")
    await client.query("UPDATE public.boxes SET collection_visibility = 'public' WHERE id = $1", [box.Below])
  } finally {
    await client.query("RESET session_replication_role")
    client.release()
  }

  // The friend owns a public, financially shared collection: their box is "another owner's box".
  await setRoot(friend, "public", true)
  otherSeeded = await seedCollection(world, friend, {
    boxes: [
      {
        name: "Friend shelf",
        items: [{ name: "Friend coin", current_value: 4, acquisition_price: 2, acquisition_date: "2024-01-01" }],
      },
    ],
    rootItems: [{ name: "Friend loose", current_value: 1 }],
  })
  await setBox(otherSeeded.boxIds["Friend shelf"], "public", true)

  await world.syncGraph()
})

afterAll(async () => {
  await world?.cleanup()
})

const RANGES: [from: string | null, to: string | null][] = [
  [null, null],
  // Day buckets across a UTC day boundary.
  ["2024-01-29", "2024-02-02"],
  // Over 366 days: month buckets.
  ["2023-01-15", "2024-06-20"],
  // Over 366 months: year buckets.
  ["1990-06-01", "2026-06-01"],
  // Over 366 years: the SQL moves the start forward.
  ["1000-01-01", "2026-01-01"],
  ["2025-01-01", null],
  [null, "2015-01-01"],
]

describe("sharing_read_stats on Neo4j", () => {
  it("matches the SQL function for every viewer, scope and range", async () => {
    const box = seeded.boxIds
    const viewers: [string, string | null][] = [
      ["guest", null],
      ["owner", owner],
      ["friend", friend],
      ["stranger", stranger],
      ["blocked by owner", blockedByOwner],
      ["blocks owner", blocksOwner],
      ["unknown user", randomUUID()],
    ]
    const scopes: [string, string | null][] = [
      ["profile", null],
      ["Shelf", box.Shelf],
      ["Drawer", box.Drawer],
      ["Ledger", box.Ledger],
      ["Pouch", box.Pouch],
      ["Closet", box.Closet],
      ["Cubby", box.Cubby],
      ["Secret (private)", box.Secret],
      ["Below (public under private)", box.Below],
      ["Vault (private)", box.Vault],
      ["another owner's box", otherSeeded.boxIds["Friend shelf"]],
      ["unknown box", randomUUID()],
    ]
    const seen: Record<string, number> = {}
    for (const [, viewer] of viewers) {
      for (const [scope, boxId] of scopes) {
        const ranges = scope === "profile" || scope === "Shelf" || scope === "Drawer" ? RANGES : RANGES.slice(0, 2)
        for (const [from, to] of ranges) {
          const data = (await expectSame({
            p_owner_id: owner,
            p_viewer_id: viewer,
            p_box_id: boxId,
            p_from: from,
            p_to: to,
          })) as {
            ok: boolean
            data?: { bucket: string }
            error?: { code: string }
          }
          const key = data.ok ? `ok:${data.data?.bucket}` : `error:${data.error?.code}`
          seen[key] = (seen[key] ?? 0) + 1
        }
      }
    }
    // The fixture exercises every bucket size and the not_found envelope.
    expect(Object.keys(seen).sort()).toEqual(["error:not_found", "ok:day", "ok:month", "ok:year"])
  })

  it("sums only what the viewer may see, to the cent", async () => {
    const guest = (await expectSame({ p_owner_id: owner, p_viewer_id: null })) as { data: Record<string, unknown> }
    // Coin + Stamp (Shelf), Pearl (Pouch), Loose + Ticket (root).
    expect(guest.data.currentValue).toBe(30.83)
    expect(guest.data.totalAcquisition).toBe(20.36)
    expect(guest.data.viewerCategory).toBe("guest")
    const friendView = (await expectSame({ p_owner_id: owner, p_viewer_id: friend })) as {
      data: Record<string, unknown>
    }
    // Plus Ring (Drawer) and Watch (Cubby).
    expect(friendView.data.currentValue).toBe(381.32)
    expect(friendView.data.viewerCategory).toBe("friend")
    const ownerView = (await expectSame({ p_owner_id: owner, p_viewer_id: owner })) as { data: Record<string, unknown> }
    expect(ownerView.data.currentValue).toBe(381.32)
    expect(ownerView.data.viewerCategory).toBe("owner")
  })

  it("returns the SQL's errors for bad requests", async () => {
    // from after to: invalid_input before anything else, even for an unknown owner.
    await expectSame({ p_owner_id: owner, p_viewer_id: null, p_from: "2025-01-02", p_to: "2025-01-01" })
    await expectSame({ p_owner_id: randomUUID(), p_viewer_id: null, p_from: "2025-01-02", p_to: "2025-01-01" })
    await expectSame({ p_owner_id: randomUUID(), p_viewer_id: null })
    await expectSame({ p_owner_id: null, p_viewer_id: null })
    // Upper-case ids cast like Postgres does.
    await expectSame({
      p_owner_id: owner.toUpperCase(),
      p_viewer_id: friend.toUpperCase(),
      p_box_id: seeded.boxIds.Drawer.toUpperCase(),
    })
    // Arguments that do not cast fail before the function runs, on both backends.
    for (const args of [
      { p_owner_id: "not-a-uuid", p_viewer_id: null },
      { p_owner_id: owner, p_viewer_id: null, p_box_id: "nope" },
      { p_owner_id: owner, p_viewer_id: null, p_from: "2024-02-30" },
      { p_owner_id: owner, p_viewer_id: null, p_to: "2024-13-01" },
    ]) {
      const { sql, graph } = await both(args)
      expect(sql.error, JSON.stringify(args)).not.toBeNull()
      expect(graph.error, JSON.stringify(args)).not.toBeNull()
    }
  })

  it("follows root and box settings changes, and hides an unpublishable owner", async () => {
    // Today's buckets and the future: the as-of value switches to the current value from today on.
    await expectSame({ p_owner_id: owner, p_viewer_id: null, p_from: dayFromToday(-3), p_to: dayFromToday(3) })
    await expectSame({ p_owner_id: owner, p_viewer_id: null, p_from: dayFromToday(10), p_to: null })

    // The legacy public-under-private box would make the clamp below fail; narrowing it is an ordinary write.
    await setBox(seeded.boxIds.Below, "private", true)
    await setRoot(owner, "friends", true)
    await world.syncGraph()
    await expectSame({ p_owner_id: owner, p_viewer_id: null })
    await expectSame({ p_owner_id: owner, p_viewer_id: friend })

    await setRoot(owner, "friends", false)
    await world.syncGraph()
    await expectSame({ p_owner_id: owner, p_viewer_id: friend })

    await world.pg.query("UPDATE public.users SET public_access_disabled_at = timezone('utc', now()) WHERE id = $1", [
      friend,
    ])
    await world.syncGraph()
    for (const viewer of [null, friend, owner]) {
      const data = (await expectSame({ p_owner_id: friend, p_viewer_id: viewer })) as {
        ok: boolean
        error?: { code: string }
      }
      expect(data.ok).toBe(false)
      expect(data.error?.code).toBe("not_found")
      await expectSame({ p_owner_id: friend, p_viewer_id: viewer, p_box_id: otherSeeded.boxIds["Friend shelf"] })
    }
  })
})
