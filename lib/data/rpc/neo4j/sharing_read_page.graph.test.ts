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

const page = (ownerId: string, viewerId: string | null, surface: unknown, extra: Record<string, unknown> = {}) => ({
  p_owner_id: ownerId,
  p_viewer_id: viewerId,
  p_surface: surface,
  p_parent_id: null,
  p_after_key: null,
  p_expected_revision: null,
  ...extra,
})

describe("sharing_read_page on Neo4j matches the SQL function", () => {
  it("pages every surface the same way for every viewer", async () => {
    const parents: (string | null)[] = [null, ...Object.keys(fx.boxIds).map((name) => fx.boxIds[name]), randomUUID()]
    const seen: Record<string, number> = {}
    for (const viewerLabel of Object.keys(fx.viewers)) {
      const viewer = fx.viewers[viewerLabel]
      for (const surface of ["boxes", "items", "wishlist"]) {
        for (const parent of parents) {
          const result = await expectSamePages(
            fx.world,
            "sharing_read_page",
            page(fx.ownerId, viewer, surface, { p_parent_id: parent }),
            "rows",
            "p_after_key",
            `${viewerLabel} ${surface}`
          )
          seen[`${viewerLabel}:${surface}`] = (seen[`${viewerLabel}:${surface}`] ?? 0) + result.rows
          if (result.pages > 1) seen[`${viewerLabel}:${surface}:paged`] = 1
        }
      }
    }
    // The fixture really exercises paging and visibility.
    expect(seen["guest:boxes:paged"]).toBe(1)
    expect(seen["guest:items:paged"]).toBe(1)
    expect(seen["guest:wishlist:paged"]).toBe(1)
    expect(seen["friend:boxes"]).toBeGreaterThan(seen["guest:boxes"])
    expect(seen["owner:boxes"]).toBe(seen["friend:boxes"])
    expect(seen["blockedByOwner:boxes"]).toBe(0)
    expect(seen["blockerOfOwner:items"]).toBe(0)
  })

  it("rejects a stale revision and accepts the current one, also as a string", async () => {
    const first = await expectSameRpc(fx.world, "sharing_read_page", page(fx.ownerId, null, "boxes"))
    const revision = BigInt(first.data.revision)
    for (const expected of [
      (revision - BigInt(1)).toString(),
      Number(revision + BigInt(1)),
      first.data.revision,
      Number(revision),
    ]) {
      for (const surface of ["boxes", "items", "wishlist", "bogus"]) {
        await expectSameRpc(
          fx.world,
          "sharing_read_page",
          page(fx.ownerId, null, surface, { p_expected_revision: expected })
        )
      }
    }
    const stale = await expectSameRpc(
      fx.world,
      "sharing_read_page",
      page(fx.ownerId, null, "items", { p_expected_revision: "0" })
    )
    expect(stale.error.code).toBe("cursor_reset")
    // Second page with a stale revision.
    const items = await expectSameRpc(fx.world, "sharing_read_page", page(fx.ownerId, null, "items"))
    await expectSameRpc(
      fx.world,
      "sharing_read_page",
      page(fx.ownerId, null, "items", { p_after_key: items.data.rows[19].key, p_expected_revision: "1" })
    )
  })

  it("treats malformed input as the SQL does", async () => {
    const shelf = fx.boxIds["Shelf"]
    const cases: [string, unknown, unknown][] = [
      ["boxes", null, { id: "bad", value: "bad" }],
      ["boxes", null, { id: null, value: null }],
      ["boxes", null, { id: randomUUID(), value: "3" }],
      ["boxes", null, { id: randomUUID(), value: 3.5 }],
      ["boxes", null, { id: randomUUID(), value: 2147483648 }],
      ["boxes", null, { id: randomUUID() }],
      ["boxes", null, [1, 2]],
      ["boxes", null, "key"],
      ["boxes", null, { id: randomUUID().toUpperCase(), value: 3 }],
      ["items", shelf, { id: randomUUID().replace(/-/g, ""), value: -5 }],
      ["items", null, { id: `{${randomUUID()}}`, value: 7 }],
      ["wishlist", null, { id: randomUUID(), value: 3 }],
      ["wishlist", null, { id: randomUUID(), value: "not a time" }],
      ["wishlist", null, { id: randomUUID(), value: "2026-13-01T00:00:00Z" }],
      ["wishlist", null, { id: randomUUID(), value: "2026-06-01T12:00:00.123456Z" }],
      ["wishlist", null, { id: randomUUID(), value: "2026-06-01 12:00:00.1234565+02:00" }],
      ["wishlist", null, { id: randomUUID(), value: "2026-06-01" }],
      ["wishlist", shelf, { id: "ffffffff-ffff-4fff-bfff-ffffffffffff", value: "2100-01-01T00:00:00Z" }],
      ["bogus", null, null],
      ["", null, null],
      ["BOXES", null, null],
    ]
    for (const [surface, parent, key] of cases) {
      for (const viewer of [null, fx.viewers.blockedByOwner]) {
        await expectSameRpc(
          fx.world,
          "sharing_read_page",
          page(fx.ownerId, viewer, surface, { p_parent_id: parent, p_after_key: key })
        )
      }
    }
    // Hidden or foreign parents look exactly like missing ones.
    for (const parent of [
      fx.boxIds["Vault"],
      fx.boxIds["Friends room"],
      fx.disabledSeed.boxIds["Open box"],
      randomUUID(),
    ]) {
      for (const surface of ["boxes", "items", "wishlist"]) {
        const data = await expectSameRpc(
          fx.world,
          "sharing_read_page",
          page(fx.ownerId, null, surface, { p_parent_id: parent })
        )
        expect(data.error.code).toBe("not_found")
      }
    }
  })

  it("fails the same way on arguments PostgREST cannot cast", async () => {
    for (const args of [
      page("not-a-uuid", null, "boxes"),
      page(fx.ownerId, "nope", "boxes"),
      page(fx.ownerId, null, "boxes", { p_parent_id: "nope" }),
      page(fx.ownerId, null, "boxes", { p_expected_revision: "abc" }),
      page(fx.ownerId, null, "boxes", { p_expected_revision: 1.5 }),
    ]) {
      await expectSameRpc(fx.world, "sharing_read_page", args)
    }
    const { p_viewer_id: _omitted, ...missing } = page(fx.ownerId, null, "boxes")
    await expectSameRpc(fx.world, "sharing_read_page", missing)
  })

  it("hides unpublishable owners and gates a friends-only root", async () => {
    const owners = [fx.disabledOwnerId, fx.sandboxOwnerId, fx.friendsRootOwnerId, randomUUID()]
    for (const ownerId of owners) {
      for (const viewer of [null, ownerId, fx.viewers.friend]) {
        for (const surface of ["boxes", "items", "wishlist"]) {
          await expectSameRpc(fx.extra, "sharing_read_page", page(ownerId, viewer, surface))
        }
      }
    }
    const guest = await expectSameRpc(fx.extra, "sharing_read_page", page(fx.friendsRootOwnerId, null, "items"))
    expect(guest.error.code).toBe("not_found")
    const self = await expectSameRpc(
      fx.extra,
      "sharing_read_page",
      page(fx.friendsRootOwnerId, fx.friendsRootOwnerId, "items")
    )
    expect(self.data.rows.length).toBeGreaterThan(0)
    const disabled = await expectSameRpc(
      fx.extra,
      "sharing_read_page",
      page(fx.disabledOwnerId, fx.disabledOwnerId, "boxes")
    )
    expect(disabled.error.code).toBe("not_found")
  })
})
