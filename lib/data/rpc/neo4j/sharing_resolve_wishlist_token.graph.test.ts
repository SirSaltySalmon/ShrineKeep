import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildPublicFixture, expectSameRpc, type PublicFixture } from "./sharing_read_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

let fx: PublicFixture

beforeAll(async () => {
  fx = await buildPublicFixture()
})

afterAll(async () => {
  await fx?.cleanup()
})

const resolve = (token: unknown, viewerId: unknown) => ({ p_token: token, p_viewer_id: viewerId })

describe("sharing_resolve_wishlist_token on Neo4j matches the SQL function", () => {
  it("resolves an enabled link for every viewer the context admits", async () => {
    const answers: Record<string, any> = {}
    for (const label of Object.keys(fx.viewers)) {
      answers[label] = await expectSameRpc(
        fx.world,
        "sharing_resolve_wishlist_token",
        resolve(fx.token, fx.viewers[label]),
        label
      )
    }
    expect(answers.guest.data.ownerId).toBe(fx.ownerId)
    expect(answers.blockedByOwner.error.code).toBe("not_found")
    expect(answers.blockerOfOwner.error.code).toBe("not_found")
  })

  it("rejects malformed, unknown, disabled and unpublished links the same way", async () => {
    for (const token of ["bad token!", "short", "x".repeat(129), "missing-token", "", 12345678, null]) {
      await expectSameRpc(fx.world, "sharing_resolve_wishlist_token", resolve(token, null))
    }
    const disabled = await fx.extra.pg.query(
      "SELECT wishlist_share_token FROM public.user_settings WHERE user_id = $1",
      [fx.disabledOwnerId]
    )
    const data = await expectSameRpc(
      fx.extra,
      "sharing_resolve_wishlist_token",
      resolve(disabled.rows[0].wishlist_share_token, null)
    )
    expect(data.error.code).toBe("not_found")
    await expectSameRpc(fx.world, "sharing_resolve_wishlist_token", resolve(fx.token, "nope"))
    await expectSameRpc(fx.world, "sharing_resolve_wishlist_token", { p_token: fx.token })

    // Turning the link off hides it; the token itself is kept.
    await fx.world.pg.query("UPDATE public.user_settings SET wishlist_link_enabled = false WHERE user_id = $1", [
      fx.ownerId,
    ])
    await fx.world.syncGraph()
    const off = await expectSameRpc(fx.world, "sharing_resolve_wishlist_token", resolve(fx.token, fx.ownerId))
    expect(off.error.code).toBe("not_found")
  })
})
