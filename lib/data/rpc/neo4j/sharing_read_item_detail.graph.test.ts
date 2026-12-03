import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildPublicFixture, expectSamePages, expectSameRpc, type PublicFixture } from "./sharing_read_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 })

let fx: PublicFixture

beforeAll(async () => {
  fx = await buildPublicFixture()
})

afterAll(async () => {
  await fx?.cleanup()
})

const detail = (
  ownerId: unknown,
  viewerId: unknown,
  itemId: unknown,
  surface: unknown,
  extra: Record<string, unknown> = {}
) => ({
  p_owner_id: ownerId,
  p_viewer_id: viewerId,
  p_item_id: itemId,
  p_surface: surface,
  p_photos_after_key: null,
  p_expected_revision: null,
  ...extra,
})

describe("sharing_read_item_detail on Neo4j matches the SQL function", () => {
  it("answers every item, surface and viewer the same way", async () => {
    const items = [...fx.ownedItemIds, ...fx.wishlistItemIds, randomUUID()]
    let found = 0
    for (const label of Object.keys(fx.viewers)) {
      for (const itemId of items) {
        for (const surface of ["items", "wishlist"]) {
          const data = await expectSameRpc(
            fx.world,
            "sharing_read_item_detail",
            detail(fx.ownerId, fx.viewers[label], itemId, surface),
            label
          )
          if (data?.ok) found++
        }
      }
    }
    expect(found).toBeGreaterThan(50)
  })

  it("pages photos with the returned keys and rechecks the revision", async () => {
    for (const label of ["guest", "friend", "owner"]) {
      const result = await expectSamePages(
        fx.world,
        "sharing_read_item_detail",
        detail(fx.ownerId, fx.viewers[label], fx.photoItemId, "items"),
        "photos",
        "p_photos_after_key",
        label
      )
      expect(result.pages).toBe(2)
      expect(result.rows).toBe(23)
    }
    const first = await expectSameRpc(
      fx.world,
      "sharing_read_item_detail",
      detail(fx.ownerId, null, fx.photoItemId, "items")
    )
    const key = first.data.photos[19].key
    for (const expected of ["0", first.data.revision]) {
      await expectSameRpc(
        fx.world,
        "sharing_read_item_detail",
        detail(fx.ownerId, null, fx.photoItemId, "items", { p_photos_after_key: key, p_expected_revision: expected })
      )
    }
  })

  it("treats malformed input as the SQL does", async () => {
    const owned = fx.photoItemId
    const keys: unknown[] = [
      { id: "bad", value: "bad" },
      { id: null, value: null },
      { id: randomUUID() },
      { id: randomUUID(), value: 5 },
      { id: randomUUID(), value: "2026-05-01T08:00:00Z" },
      { id: randomUUID(), value: "2026-02-30T08:00:00Z" },
      "key",
      [],
    ]
    for (const key of keys) {
      await expectSameRpc(
        fx.world,
        "sharing_read_item_detail",
        detail(fx.ownerId, null, owned, "items", { p_photos_after_key: key })
      )
      // A hidden item answers not_found before the key is looked at.
      await expectSameRpc(
        fx.world,
        "sharing_read_item_detail",
        detail(fx.ownerId, null, fx.seeded.itemIds["Vault item 0"], "items", { p_photos_after_key: key })
      )
    }
    for (const surface of ["boxes", "", null, "ITEMS"]) {
      await expectSameRpc(fx.world, "sharing_read_item_detail", detail(fx.ownerId, null, owned, surface))
      await expectSameRpc(
        fx.world,
        "sharing_read_item_detail",
        detail(fx.ownerId, fx.viewers.blockedByOwner, owned, surface)
      )
    }
    await expectSameRpc(fx.world, "sharing_read_item_detail", detail(fx.ownerId, null, null, "items"))
    // Another owner's item, and items of unpublishable owners.
    const foreign = fx.disabledSeed.itemIds["Open item 0"]
    await expectSameRpc(fx.world, "sharing_read_item_detail", detail(fx.ownerId, null, foreign, "items"))
    await expectSameRpc(fx.extra, "sharing_read_item_detail", detail(fx.disabledOwnerId, null, foreign, "items"))
    await expectSameRpc(
      fx.extra,
      "sharing_read_item_detail",
      detail(fx.disabledOwnerId, fx.disabledOwnerId, foreign, "items")
    )
    for (const name of ["Loose 0", "Open item 0", "Open wish 0", "Loose wish 0"]) {
      for (const viewer of [null, fx.friendsRootOwnerId]) {
        for (const surface of ["items", "wishlist"]) {
          await expectSameRpc(
            fx.extra,
            "sharing_read_item_detail",
            detail(fx.friendsRootOwnerId, viewer, fx.friendsRootSeed.itemIds[name], surface)
          )
        }
      }
    }
  })

  it("fails the same way on arguments PostgREST cannot cast", async () => {
    for (const args of [
      detail("nope", null, fx.photoItemId, "items"),
      detail(fx.ownerId, null, "nope", "items"),
      detail(fx.ownerId, null, fx.photoItemId, "items", { p_expected_revision: "x" }),
    ]) {
      await expectSameRpc(fx.world, "sharing_read_item_detail", args)
    }
    await expectSameRpc(fx.world, "sharing_read_item_detail", {
      p_owner_id: fx.ownerId,
      p_viewer_id: null,
      p_item_id: fx.photoItemId,
    })
  })
})
