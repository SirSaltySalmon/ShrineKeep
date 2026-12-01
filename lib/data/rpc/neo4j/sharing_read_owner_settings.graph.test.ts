import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { callGraphRpc } from "@/lib/data/rpc"
import { callBoth, cleanupWorlds, createPair, deepTree, type SettingsFixture } from "./sharing_settings_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

afterAll(cleanupWorlds)

const read = (side: { userId: string }) => ({ p_actor_id: side.userId })

/** Wishlist items under every kind of container: public box, friends box, root, detached. */
const wishes: SettingsFixture = {
  ...deepTree,
  root: { collection: "public", wishlist: "public" },
  spec: {
    ...deepTree.spec,
    rootItems: [{ name: "Loose wish", is_wishlist: true }, { name: "Loose coin" }],
  },
  settings: { token: undefined, linkEnabled: false, style: true, bio: "Collects things", name: "  Shown Name  " },
}

describe("sharing_read_owner_settings on Neo4j matches the SQL function", () => {
  it("reports settings, display name and guest-visible wishlist counts", async () => {
    const pair = await createPair(wishes)
    const outcome = await callBoth(pair, "sharing_read_owner_settings", read)
    expect(outcome.graph.data).toMatchObject({
      nickname: "Shown Name",
      bio: "Collects things",
      profileShareStyle: true,
      wishlistGuestTotalCount: 3,
      wishlistGuestVisibleCount: 2,
    })
  })

  it("a stored token and enabled link, and defaults for a fresh account", async () => {
    const token = `tok_${randomUUID().slice(0, 8)}`
    const pair = await createPair({ spec: {} })
    await callBoth(pair, "sharing_read_owner_settings", read)
    // Tokens are unique: give each side its own and compare the rest.
    await pair.world.pg.query("UPDATE public.user_settings SET wishlist_share_token = $2, wishlist_link_enabled = true WHERE user_id = $1", [
      pair.sql.userId,
      token,
    ])
    await pair.world.pg.query("UPDATE public.user_settings SET wishlist_share_token = $2, wishlist_link_enabled = true WHERE user_id = $1", [
      pair.graph.userId,
      `${token}_g`,
    ])
    await pair.world.syncGraph()
    const sql = await pair.world.service.rpc("sharing_read_owner_settings", read(pair.sql))
    const graph = await callGraphRpc("sharing_read_owner_settings", read(pair.graph))
    expect(graph.data.data.wishlistShareToken).toBe(`${token}_g`)
    expect({ ...graph.data.data, wishlistShareToken: token, revision: "" }).toEqual({ ...sql.data.data, revision: "" })
  })

  it("an empty or blank display name reads as null; only spaces are trimmed", async () => {
    for (const name of ["", "   ", "\tTabbed "]) {
      const pair = await createPair({ spec: {}, settings: { name } })
      await callBoth(pair, "sharing_read_owner_settings", read)
    }
  })

  it("an owner who cannot publish shows no guest-visible wishes", async () => {
    const pair = await createPair({ ...wishes, unpublishable: "disabled" })
    const outcome = await callBoth(pair, "sharing_read_owner_settings", read)
    expect(outcome.graph.data.wishlistGuestVisibleCount).toBe(0)
  })

  it("a null actor needs authentication; an unknown actor is not found; a malformed id fails the cast", async () => {
    const pair = await createPair({ spec: {} })
    expect((await callBoth(pair, "sharing_read_owner_settings", () => ({ p_actor_id: null }))).graph).toEqual({
      ok: false,
      error: { code: "authentication_required", status: 401 },
    })
    const unknown = { p_actor_id: randomUUID() }
    const sql = await pair.world.service.rpc("sharing_read_owner_settings", unknown)
    const graph = await callGraphRpc("sharing_read_owner_settings", unknown)
    expect(graph.data).toEqual(sql.data)
    expect(graph.data).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    const bad = { p_actor_id: "nope" }
    expect((await pair.world.service.rpc("sharing_read_owner_settings", bad)).error?.code).toBe("22P02")
    expect((await callGraphRpc("sharing_read_owner_settings", bad)).error?.code).toBe("22P02")
  })
})
