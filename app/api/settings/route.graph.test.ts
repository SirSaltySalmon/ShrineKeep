import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SupabaseClient } from "@supabase/supabase-js"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { readRows, writeRows } from "@/lib/graph/tx"
import { saveGraphProfileSettings } from "@/lib/data/account/neo4j"
import { GET, PUT } from "./route"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

// The route runs as the signed-in test user (RLS applies) and reaches the service client for the
// sharing read and the users.name copy; both point at the local stack.
const holder = vi.hoisted(() => ({
  session: null as null | { id: string; supabase: SupabaseClient },
  service: null as SupabaseClient | null,
}))
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => {
    const session = holder.session
    if (!session) throw new Error("no session")
    return {
      from: (table: string) => session.supabase.from(table),
      rpc: (fn: string, args?: Record<string, unknown>) => session.supabase.rpc(fn, args),
      auth: { getUser: async () => ({ data: { user: { id: session.id } }, error: null }) },
    }
  },
}))
vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: () => holder.service,
}))

function put(body: unknown): Request {
  return new Request("http://localhost/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

async function node(userId: string) {
  const [row] = await readRows(
    `MATCH (u:User {id: $userId})
     RETURN u.name AS name, u.wishlist_link_enabled AS linkEnabled, u.wishlist_share_token AS token,
            u.sharing_revision AS revision`,
    { userId }
  )
  return row
}

describe("PUT/GET /api/settings in neo4j mode: the User node is the profile record", () => {
  let world: ParityWorld
  let id: string
  const saved = {
    backend: process.env.DATA_BACKEND,
    flag: process.env.SOCIAL_SHARING_EDITS_ENABLED,
  }

  function restore(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }

  async function settingsRow() {
    const { rows } = await world.pg.query(
      "SELECT wishlist_link_enabled, wishlist_share_token FROM public.user_settings WHERE user_id = $1",
      [id]
    )
    return rows[0] as { wishlist_link_enabled: boolean; wishlist_share_token: string | null } | undefined
  }

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    id = world.owner.id
    holder.session = { id, supabase: world.owner.supabase }
    holder.service = world.service
    // The token exists only in the graph, as after a save through PUT /api/settings/profile.
    await world.pg.query(
      "UPDATE public.user_settings SET wishlist_link_enabled = false, wishlist_share_token = NULL WHERE user_id = $1",
      [id]
    )
  })

  beforeEach(() => {
    process.env.DATA_BACKEND = "neo4j"
    delete process.env.SOCIAL_SHARING_EDITS_ENABLED
  })

  afterEach(() => {
    restore("DATA_BACKEND", saved.backend)
    restore("SOCIAL_SHARING_EDITS_ENABLED", saved.flag)
  })

  afterAll(async () => {
    holder.session = null
    await world.cleanup()
  })

  it("keeps a graph-only token when the link is toggled, and never writes the link to user_settings", async () => {
    const t1 = `t1-${randomUUID()}`
    await writeRows(
      "MATCH (u:User {id: $userId}) SET u.wishlist_share_token = $token, u.wishlist_link_enabled = false",
      { userId: id, token: t1 }
    )

    const on = await PUT(put({ wishlist_link_enabled: true }) as never)
    expect(on.status).toBe(200)
    const onBody = await on.json()
    expect(onBody.wishlist_link_enabled).toBe(true)
    expect(onBody.wishlist_share_token).toBe(t1)
    expect(await node(id)).toMatchObject({ linkEnabled: true, token: t1 })

    const off = await PUT(put({ wishlist_link_enabled: false }) as never)
    expect(off.status).toBe(200)
    expect(await node(id)).toMatchObject({ linkEnabled: false, token: t1 })

    expect(await settingsRow()).toEqual({ wishlist_link_enabled: false, wishlist_share_token: null })
  })

  it("creates a token on the node when the link goes on with none stored", async () => {
    await writeRows("MATCH (u:User {id: $userId}) REMOVE u.wishlist_share_token SET u.wishlist_link_enabled = false", {
      userId: id,
    })
    const response = await PUT(put({ wishlist_link_enabled: true }) as never)
    expect(response.status).toBe(200)
    const after = await node(id)
    expect(typeof after.token).toBe("string")
    expect(after.linkEnabled).toBe(true)
    expect((await response.json()).wishlist_share_token).toBe(after.token)
    expect((await settingsRow())?.wishlist_share_token).toBeNull()
  })

  it("regenerate writes a new unique token to the graph and bumps the revision", async () => {
    const before = await node(id)
    const response = await PUT(put({ regenerate_wishlist_token: true }) as never)
    expect(response.status).toBe(200)
    const after = await node(id)
    expect(typeof after.token).toBe("string")
    expect(after.token).not.toBe(before.token)
    expect(Number(after.revision)).toBeGreaterThan(Number(before.revision))
    const [holders] = await readRows("MATCH (u:User {wishlist_share_token: $token}) RETURN count(u) AS n", {
      token: after.token,
    })
    expect(Number(holders.n)).toBe(1)
    expect((await settingsRow())?.wishlist_share_token).toBeNull()
  })

  it("a name change lands in the graph, then in users.name", async () => {
    const name = `Renamed ${id.slice(0, 6)}`
    const response = await PUT(put({ name: `  ${name}  ` }) as never)
    expect(response.status).toBe(200)
    expect((await node(id)).name).toBe(name)
    const { rows } = await world.pg.query("SELECT name FROM public.users WHERE id = $1", [id])
    expect(rows[0].name).toBe(name)
  })

  it("GET returns the graph's values with SOCIAL_SHARING_EDITS_ENABLED off", async () => {
    const token = `get-${randomUUID()}`
    await writeRows(
      "MATCH (u:User {id: $userId}) SET u.wishlist_share_token = $token, u.wishlist_link_enabled = true, u.bio = 'graph bio'",
      { userId: id, token }
    )
    const response = await GET(new Request("http://localhost/api/settings") as never)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.wishlist_link_enabled).toBe(true)
    expect(body.wishlist_share_token).toBe(token)
    expect(body.public_bio).toBe("graph bio")
  })

  it("leaves the other user's node alone", async () => {
    const other = world.users[1].id
    const before = await node(other)
    await PUT(put({ regenerate_wishlist_token: true, name: "Mine only" }) as never)
    expect(await node(other)).toEqual(before)
  })

  it("retries a candidate token another user already holds", async () => {
    const other = world.users[1].id
    const taken = `taken-${randomUUID()}`
    await writeRows("MATCH (u:User {id: $userId}) SET u.wishlist_share_token = $token", { userId: other, token: taken })
    const fresh = `fresh-${randomUUID()}`
    const candidates = [taken, fresh]
    const result = await saveGraphProfileSettings(
      id,
      { regenerate_wishlist_token: true },
      () => candidates.shift() ?? randomUUID()
    )
    expect(result.wishlist_share_token).toBe(fresh)
    expect((await node(other)).token).toBe(taken)
  })
})
