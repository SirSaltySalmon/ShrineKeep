import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { callGraphRpc } from "@/lib/data/rpc"
import { callBoth, cleanupWorlds, createPair, deepTree } from "./sharing_settings_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

afterAll(cleanupWorlds)

const preview =
  (box: string, settings: Record<string, unknown> = {}) =>
  (side: { userId: string; seed: { boxIds: Record<string, string> } }) => ({
    p_actor_id: side.userId,
    p_box_id: side.seed.boxIds[box],
    ...settings,
  })

describe("sharing_preview_box on Neo4j matches the SQL function", () => {
  it("counts descendants of a deep tree, and of a leaf", async () => {
    const pair = await createPair(deepTree)
    const top = await callBoth(pair, "sharing_preview_box", preview("Top"))
    expect(top.graph.data.descendantCount).toBe(4)
    expect(top.graph.data.affectedCount).toBeUndefined()
    expect((await callBoth(pair, "sharing_preview_box", preview("Mid"))).graph.data.descendantCount).toBe(2)
    expect((await callBoth(pair, "sharing_preview_box", preview("Leaf"))).graph.data.descendantCount).toBe(0)
  })

  it("counts the boxes a change would touch", async () => {
    const pair = await createPair(deepTree)
    const cases: Record<string, unknown>[] = [
      // Narrow Top to friends: Top, Mid (collection), Sibling.
      {
        p_collection_visibility: "friends",
        p_share_financials: true,
        p_wishlist_visibility: "public",
        p_apply_descendants: false,
      },
      // Narrow to private everywhere, applying financials.
      {
        p_collection_visibility: "private",
        p_share_financials: false,
        p_wishlist_visibility: "private",
        p_apply_descendants: true,
      },
      // No change at all.
      {
        p_collection_visibility: "public",
        p_share_financials: true,
        p_wishlist_visibility: "public",
        p_apply_descendants: false,
      },
      // Only financials, applied down.
      {
        p_collection_visibility: "public",
        p_share_financials: true,
        p_wishlist_visibility: "public",
        p_apply_descendants: true,
      },
    ]
    const counts: number[] = []
    for (const settings of cases)
      counts.push((await callBoth(pair, "sharing_preview_box", preview("Top", settings))).graph.data.affectedCount)
    expect(counts).toEqual([3, 5, 0, 2])
  })

  it("leaves affectedCount out unless all four new settings are given", async () => {
    const pair = await createPair(deepTree)
    const outcome = await callBoth(
      pair,
      "sharing_preview_box",
      preview("Top", { p_collection_visibility: "private", p_share_financials: false })
    )
    expect(outcome.graph.data.affectedCount).toBeUndefined()
  })
})

describe("sharing_preview_box on Neo4j: refusals match the SQL function", () => {
  it("another user's box and an unknown box are not found", async () => {
    const pair = await createPair(deepTree)
    const other = await callBoth(pair, "sharing_preview_box", (side) => ({
      p_actor_id: side.userId,
      p_box_id: (side.role === "sql" ? pair.graph : pair.sql).seed.boxIds.Top,
    }))
    expect(other.graph).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    await callBoth(pair, "sharing_preview_box", (side) => ({ p_actor_id: side.userId, p_box_id: randomUUID() }))
  })

  it("an owner who cannot publish is forbidden", async () => {
    for (const unpublishable of ["sandbox", "disabled"] as const) {
      const pair = await createPair({ ...deepTree, unpublishable })
      const outcome = await callBoth(pair, "sharing_preview_box", preview("Top"))
      expect(outcome.graph).toEqual({ ok: false, error: { code: "mutation_forbidden", status: 403 } })
    }
  })

  it("a null actor needs authentication; malformed ids and audiences fail the cast", async () => {
    const pair = await createPair({ spec: { boxes: [{ name: "Only" }] } })
    await callBoth(pair, "sharing_preview_box", (side) => ({ p_actor_id: null, p_box_id: side.seed.boxIds.Only }))
    for (const args of [
      { p_actor_id: "nope", p_box_id: randomUUID() },
      { p_actor_id: pair.graph.userId, p_box_id: pair.graph.seed.boxIds.Only, p_collection_visibility: "everyone" },
    ]) {
      const sql = await pair.world.service.rpc("sharing_preview_box", args)
      const graph = await callGraphRpc("sharing_preview_box", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })
})
