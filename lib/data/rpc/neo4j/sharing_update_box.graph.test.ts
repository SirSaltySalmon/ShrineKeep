import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { callGraphRpc } from "@/lib/data/rpc"
import { comparableSnapshot, snapshotGraph } from "@/lib/graph/testing/world"
import {
  callBoth,
  cleanupWorlds,
  createPair,
  deepTree,
  revisions,
  type Pair,
  type Side,
} from "./sharing_settings_testing"

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

afterAll(cleanupWorlds)

interface Change {
  collection: string
  wishlist: string
  financials: boolean
  apply: boolean
  /** Override the expected revision (default: each side's current one). */
  revision?: (current: string) => string
  /** Override the expected descendant count (default: the box's real count). */
  descendants?: number
  /** Use the other side's box id. */
  foreign?: boolean
}

const DESCENDANTS: Record<string, number> = { Top: 4, Mid: 2, Low: 1, Leaf: 0, Sibling: 0, Other: 0 }

/** Apply one sharing_update_box to both sides and compare. */
async function update(pair: Pair, box: string, change: Change) {
  const current = await revisions(pair)
  return callBoth(
    pair,
    "sharing_update_box",
    (side: Side) => ({
      p_actor_id: side.userId,
      p_box_id: (change.foreign ? (side.role === "sql" ? pair.graph : pair.sql) : side).seed.boxIds[box],
      p_collection_visibility: change.collection,
      p_share_financials: change.financials,
      p_wishlist_visibility: change.wishlist,
      p_apply_descendants: change.apply,
      p_expected_revision: (change.revision ?? ((rev: string) => rev))(current[side.role]),
      p_expected_descendant_count: change.descendants ?? DESCENDANTS[box],
    }),
    { write: true }
  )
}

type BoxRow = { name: string; collection_visibility: string; wishlist_visibility: string; share_financials: boolean }

/** Each box as "collection/wishlist/financials" in the graph (the comparison with Postgres is done in callBoth). */
async function boxes(pair: Pair): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const row of comparableSnapshot(await snapshotGraph(pair.graph.userId)).boxes as BoxRow[]) {
    out[row.name] = `${row.collection_visibility}/${row.wishlist_visibility}/${row.share_financials ? "$" : "-"}`
  }
  return out
}

describe("sharing_update_box on Neo4j matches the SQL function", () => {
  it("narrowing a mid-level box clamps every wider descendant", async () => {
    const pair = await createPair(deepTree)
    const outcome = await update(pair, "Mid", {
      collection: "private",
      wishlist: "private",
      financials: true,
      apply: false,
    })
    expect(outcome.graph.ok).toBe(true)
    expect(await boxes(pair)).toMatchObject({
      Mid: "private/private/$",
      Low: "private/private/-",
      Leaf: "private/private/$",
      Top: "public/public/$",
    })
  })

  it("narrowing one dimension clamps only that dimension", async () => {
    const pair = await createPair(deepTree)
    await update(pair, "Top", { collection: "friends", wishlist: "public", financials: true, apply: false })
    expect(await boxes(pair)).toMatchObject({
      Top: "friends/public/$",
      Mid: "friends/friends/$",
      Sibling: "friends/public/-",
    })
  })

  it("widening within the container is accepted, and does not widen descendants", async () => {
    const pair = await createPair(deepTree)
    await update(pair, "Low", { collection: "public", wishlist: "friends", financials: false, apply: false })
    expect(await boxes(pair)).toMatchObject({ Low: "public/friends/-", Leaf: "friends/private/$" })
  })

  it("widening a box beyond its parent is a privacy conflict and changes nothing", async () => {
    const pair = await createPair(deepTree)
    const outcome = await update(pair, "Low", {
      collection: "friends",
      wishlist: "public",
      financials: false,
      apply: false,
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "privacy_conflict", status: 409 } })
  })

  it("widening a top-level box beyond the root values is a privacy conflict", async () => {
    const pair = await createPair({
      ...deepTree,
      root: { collection: "friends", wishlist: "public" },
      audiences: [
        ["Top", "friends", "public"],
        ["Other", "friends", "friends"],
      ],
    })
    const outcome = await update(pair, "Other", {
      collection: "public",
      wishlist: "public",
      financials: false,
      apply: false,
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "privacy_conflict", status: 409 } })
    await update(pair, "Other", { collection: "friends", wishlist: "public", financials: true, apply: false })
  })

  it("changing only financials, without and then with apply-to-descendants", async () => {
    const pair = await createPair(deepTree)
    await update(pair, "Top", { collection: "public", wishlist: "public", financials: false, apply: false })
    expect(await boxes(pair)).toMatchObject({
      Top: "public/public/-",
      Mid: "public/friends/$",
      Sibling: "public/public/-",
    })
    await update(pair, "Top", { collection: "public", wishlist: "public", financials: true, apply: true })
    expect(await boxes(pair)).toMatchObject({
      Top: "public/public/$",
      Mid: "public/friends/$",
      Low: "friends/friends/$",
      Leaf: "friends/private/$",
      Sibling: "public/public/$",
    })
  })

  it("narrowing and applying financials together", async () => {
    const pair = await createPair(deepTree)
    await update(pair, "Top", { collection: "friends", wishlist: "private", financials: false, apply: true })
    expect(await boxes(pair)).toMatchObject({
      Top: "friends/private/-",
      Mid: "friends/private/-",
      Low: "friends/private/-",
      Sibling: "friends/private/-",
      Other: "friends/public/-",
    })
  })

  it("a sequence of edits keeps both stores in step", async () => {
    const pair = await createPair(deepTree)
    await update(pair, "Leaf", { collection: "private", wishlist: "private", financials: false, apply: false })
    await update(pair, "Mid", { collection: "friends", wishlist: "friends", financials: false, apply: true })
    await update(pair, "Low", { collection: "friends", wishlist: "private", financials: true, apply: false })
    await update(pair, "Top", { collection: "private", wishlist: "private", financials: true, apply: true })
  })
})

describe("sharing_update_box on Neo4j: refusals match the SQL function and change nothing", () => {
  it("a stale revision is a revision conflict", async () => {
    const pair = await createPair(deepTree)
    const outcome = await update(pair, "Mid", {
      collection: "private",
      wishlist: "private",
      financials: false,
      apply: false,
      revision: (rev) => (BigInt(rev) - BigInt(1)).toString(),
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "revision_conflict", status: 409 } })
  })

  it("a changed descendant count is a revision conflict", async () => {
    const pair = await createPair(deepTree)
    const outcome = await update(pair, "Top", {
      collection: "private",
      wishlist: "private",
      financials: false,
      apply: false,
      descendants: 3,
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "revision_conflict", status: 409 } })
  })

  it("another user's box and an unknown box are not found", async () => {
    const pair = await createPair(deepTree)
    const outcome = await update(pair, "Top", {
      collection: "private",
      wishlist: "private",
      financials: false,
      apply: false,
      foreign: true,
    })
    expect(outcome.graph).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    const current = await revisions(pair)
    await callBoth(pair, "sharing_update_box", (side) => ({
      p_actor_id: side.userId,
      p_box_id: randomUUID(),
      p_collection_visibility: "private",
      p_share_financials: false,
      p_wishlist_visibility: "private",
      p_apply_descendants: false,
      p_expected_revision: current[side.role],
      p_expected_descendant_count: 0,
    }))
  })

  it("an owner who cannot publish is forbidden, even when narrowing", async () => {
    for (const unpublishable of ["sandbox", "disabled"] as const) {
      const pair = await createPair({ ...deepTree, unpublishable })
      const outcome = await update(pair, "Mid", {
        collection: "private",
        wishlist: "private",
        financials: false,
        apply: false,
      })
      expect(outcome.graph).toEqual({ ok: false, error: { code: "mutation_forbidden", status: 403 } })
    }
  })

  it("missing or negative inputs are invalid, before the actor is checked", async () => {
    const pair = await createPair(deepTree)
    const current = await revisions(pair)
    const base = (side: Side) => ({
      p_actor_id: side.userId,
      p_box_id: side.seed.boxIds.Top,
      p_collection_visibility: "public",
      p_share_financials: true,
      p_wishlist_visibility: "public",
      p_apply_descendants: false,
      p_expected_revision: current[side.role],
      p_expected_descendant_count: 4,
    })
    for (const patch of [
      { p_collection_visibility: null },
      { p_apply_descendants: null },
      { p_expected_revision: -1 },
      { p_expected_descendant_count: -1 },
      { p_actor_id: null, p_share_financials: null },
    ]) {
      const outcome = await callBoth(pair, "sharing_update_box", (side) => ({ ...base(side), ...patch }))
      expect(outcome.graph).toEqual({ ok: false, error: { code: "invalid_input", status: 400 } })
    }
    const anonymous = await callBoth(pair, "sharing_update_box", (side) => ({ ...base(side), p_actor_id: null }))
    expect(anonymous.graph).toEqual({ ok: false, error: { code: "authentication_required", status: 401 } })
  })

  it("malformed arguments fail the cast on both", async () => {
    const pair = await createPair({ spec: { boxes: [{ name: "Only" }] } })
    for (const patch of [{ p_box_id: "nope" }, { p_wishlist_visibility: "everyone" }, { p_expected_revision: "abc" }]) {
      const args = {
        p_actor_id: pair.graph.userId,
        p_box_id: pair.graph.seed.boxIds.Only,
        p_collection_visibility: "private",
        p_share_financials: false,
        p_wishlist_visibility: "private",
        p_apply_descendants: false,
        p_expected_revision: "1",
        p_expected_descendant_count: 0,
        ...patch,
      }
      const sql = await pair.world.service.rpc("sharing_update_box", args)
      const graph = await callGraphRpc("sharing_update_box", args)
      expect(sql.error?.code).toBe("22P02")
      expect(graph.error?.code).toBe("22P02")
    }
  })
})
