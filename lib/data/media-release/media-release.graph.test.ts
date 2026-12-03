import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { readRows, writeRows } from "@/lib/graph/tx"
import { callGraphRpc, getBackendRpc } from "@/lib/data/rpc"
import { deleteItems } from "@/lib/api/delete-item"
import { deleteBoxes } from "@/lib/api/delete-box"
import { applyItemPatch } from "@/lib/api/patch-item"
import { POST as deletePhotoRoute } from "@/app/api/photos/delete/route"
import { cleanupMediaWorld, insertAsset } from "@/lib/data/rpc/neo4j/media_testing"
import { setCutoverMarkerCheckForTesting } from "@/lib/data/rpc/neo4j/media_gc_graph"
import { setMediaReleaseScheduler } from "./index"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

/**
 * Releasing a graph reference queues the asset (`media_gc_queue`), end to end
 * against the local stack: the graph writes, the registry reads and the real
 * SQL enqueue. Every asset and photo belongs to this file's own users; the
 * photos exist only in the graph (as they will after the cutover), so
 * Postgres holds no reference of its own.
 */

vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

const session = vi.hoisted(() => ({ userId: "" }))
vi.mock("@/lib/judge/require-mutable-user", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return {
    requireMutableUser: async () => ({
      ok: true,
      user: { id: session.userId },
      supabase: createLocalSupabase("authenticated", session.userId),
    }),
  }
})

let world: ParityWorld
let owner: string
let other: string
let seeded: SeededCollection
let pending: Promise<void>[] = []

async function flush(): Promise<void> {
  const tasks = pending
  pending = []
  await Promise.all(tasks)
}

/** A photo that exists only in the graph, as one created in neo4j mode. */
async function graphPhoto(itemId: string, storagePath: string | null, assetId: string | null): Promise<string> {
  const id = randomUUID()
  await writeRows(
    `MATCH (i:Item {id: $itemId})
     CREATE (i)-[:HAS_PHOTO]->(:Photo {id: $id, url: 'https://example.invalid/p.jpg', storage_path: $storagePath,
       asset_id: $assetId, is_thumbnail: false, uploaded_at: datetime()})`,
    { itemId, id, storagePath, assetId }
  )
  return id
}

async function queued(assetId: string): Promise<boolean> {
  const result = await world.pg.query("SELECT 1 FROM public.media_gc_queue WHERE asset_id = $1", [assetId])
  return result.rowCount === 1
}

const ownAsset = (state = "ready") => insertAsset(world, owner, "item-photos", state)

beforeAll(async () => {
  world = await createParityWorld({ users: 2 })
  owner = world.owner.id
  other = world.users[1].id
  seeded = await seedCollection(world, owner, {
    boxes: [
      {
        name: "Doomed",
        items: [{ name: "Doomed item" }],
        children: [{ name: "Doomed inner", items: [{ name: "Inner item" }] }],
      },
    ],
    rootItems: [
      { name: "Delete me" },
      { name: "Copy A" },
      { name: "Copy B" },
      { name: "Photo host" },
      { name: "Edit remove" },
      { name: "Edit swap" },
      { name: "Flag off" },
      { name: "Edit clear" },
      { name: "Path A" },
      { name: "Path B" },
      { name: "Discard host" },
    ],
  })
  await seedCollection(world, other, { rootItems: [{ name: "Theirs" }] })
  await world.syncGraph()
})

afterAll(async () => {
  setCutoverMarkerCheckForTesting(null)
  await cleanupMediaWorld(world)
})

beforeEach(() => {
  // The local graph is shared and carries no cutover marker; stand in for it.
  setCutoverMarkerCheckForTesting(async () => true)
  vi.stubEnv("DATA_BACKEND", "neo4j")
  vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
  session.userId = owner
  pending = []
  setMediaReleaseScheduler((task) => {
    pending.push(task())
  })
})

afterEach(() => {
  setMediaReleaseScheduler(null)
  vi.unstubAllEnvs()
})

describe("releasing graph photos queues their assets", () => {
  it("item delete queues the photo's asset", async () => {
    const asset = await ownAsset()
    await graphPhoto(seeded.itemIds["Delete me"], asset.path, asset.id)
    const result = await deleteItems(world.owner.supabase as never, owner, [seeded.itemIds["Delete me"]])
    expect(result).toEqual({ deletedPhotos: 0, deletedCount: 1 })
    await flush()
    expect(await queued(asset.id)).toBe(true)
  })

  it("does not queue an asset another photo still uses (two photos sharing one asset after a copy)", async () => {
    const asset = await ownAsset()
    await graphPhoto(seeded.itemIds["Copy A"], asset.path, asset.id)
    await graphPhoto(seeded.itemIds["Copy B"], asset.path, asset.id)
    await deleteItems(world.owner.supabase as never, owner, [seeded.itemIds["Copy A"]])
    await flush()
    expect(await queued(asset.id)).toBe(false)
  })

  it("box delete-all queues every asset in the subtree, including a path-only photo's", async () => {
    const top = await ownAsset()
    const inner = await ownAsset()
    const pathOnly = await ownAsset()
    await graphPhoto(seeded.itemIds["Doomed item"], top.path, top.id)
    await graphPhoto(seeded.itemIds["Inner item"], inner.path, inner.id)
    await graphPhoto(seeded.itemIds["Inner item"], pathOnly.path, null)
    await expect(
      deleteBoxes(world.owner.supabase as never, owner, [seeded.boxIds["Doomed"]], "delete-all")
    ).resolves.toEqual({
      deletedCount: 1,
    })
    await flush()
    expect([await queued(top.id), await queued(inner.id), await queued(pathOnly.id)]).toEqual([true, true, true])
  })

  it("the photo delete route queues the asset and removes no file", async () => {
    const asset = await ownAsset()
    const photoId = await graphPhoto(seeded.itemIds["Photo host"], asset.path, asset.id)
    const response = await deletePhotoRoute(
      new Request("http://localhost/api/photos/delete", { method: "POST", body: JSON.stringify({ photoId }) }) as never
    )
    expect(await response.json()).toEqual({ success: true, deletedFromStorage: false })
    await flush()
    expect(await queued(asset.id)).toBe(true)
  })

  it("an edit that removes a photo queues its asset", async () => {
    const asset = await ownAsset()
    const photoId = await graphPhoto(seeded.itemIds["Edit remove"], asset.path, asset.id)
    await applyItemPatch({
      supabase: world.owner.supabase as never,
      userId: owner,
      patch: { id: seeded.itemIds["Edit remove"], photos: { delete: [photoId] } },
      graphDeps: { service: () => world.service },
    })
    await flush()
    expect(await queued(asset.id)).toBe(true)
  })

  it("an edit that swaps asset A for B queues A, not B", async () => {
    const a = await ownAsset()
    const b = await ownAsset()
    const photoId = await graphPhoto(seeded.itemIds["Edit swap"], a.path, a.id)
    await applyItemPatch({
      supabase: world.owner.supabase as never,
      userId: owner,
      patch: {
        id: seeded.itemIds["Edit swap"],
        photos: { update: [{ id: photoId, asset_id: b.id, storage_path: b.path }] },
      },
      graphDeps: { service: () => world.service },
    })
    await flush()
    expect(await queued(a.id)).toBe(true)
    expect(await queued(b.id)).toBe(false)
    const rows = await readRows("MATCH (p:Photo {id: $photoId}) RETURN p.asset_id AS assetId", { photoId })
    expect(rows[0].assetId).toBe(b.id)
  })

  it("an edit that clears a photo's asset but keeps its path does not queue the file it still shows", async () => {
    const asset = await ownAsset()
    const photoId = await graphPhoto(seeded.itemIds["Edit clear"], asset.path, asset.id)
    await applyItemPatch({
      supabase: world.owner.supabase as never,
      userId: owner,
      patch: { id: seeded.itemIds["Edit clear"], photos: { update: [{ id: photoId, asset_id: null }] } },
      graphDeps: { service: () => world.service },
    })
    await flush()
    expect(await queued(asset.id)).toBe(false)
  })

  it("does not queue an asset a path-only photo of the user still uses", async () => {
    const asset = await ownAsset()
    await graphPhoto(seeded.itemIds["Path A"], asset.path, asset.id)
    await graphPhoto(seeded.itemIds["Path B"], asset.path, null)
    await deleteItems(world.owner.supabase as never, owner, [seeded.itemIds["Path A"]])
    await flush()
    expect(await queued(asset.id)).toBe(false)
  })

  it("queues nothing while the graph does not own storage", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    const asset = await ownAsset()
    await graphPhoto(seeded.itemIds["Flag off"], asset.path, asset.id)
    await deleteItems(world.owner.supabase as never, owner, [seeded.itemIds["Flag off"]])
    expect(pending).toHaveLength(0)
    await flush()
    expect(await queued(asset.id)).toBe(false)
  })
})

describe("paste resolves asset ids on the server", () => {
  const ROOT = "a0000000-0000-4000-8000-0000000000aa"

  it("sets the owner's ready asset by path and leaves every other photo without one", async () => {
    const ready = await ownAsset()
    const deleting = await ownAsset("deleting")
    const deleted = await ownAsset("deleted")
    const foreign = await insertAsset(world, other, "item-photos")
    const photo = (path: string, assetId: string | null) => ({
      url: "https://example.invalid/p.jpg",
      storage_path: path,
      asset_id: assetId,
      is_thumbnail: false,
    })
    const result = await callGraphRpc("paste_box_trees_atomic", {
      p_user_id: owner,
      p_target_parent_box_id: null,
      p_cap: null,
      p_nodes: [{ temp_id: ROOT, parent_temp_id: null, name: "Pasted", description: null, position: 99 }],
      p_items: [
        {
          box_temp_id: ROOT,
          position: 0,
          name: "Pasted item",
          description: null,
          current_value: null,
          acquisition_date: null,
          acquisition_price: null,
          thumbnail_url: null,
          // The payload's asset ids are ignored, even one naming another user's asset.
          photos: [
            photo(ready.path, foreign.id),
            photo(foreign.path, foreign.id),
            photo(deleting.path, deleting.id),
            photo(deleted.path, null),
          ],
          tag_ids: [],
          value_history: [],
        },
      ],
      p_wishlist_items: [],
    })
    expect(result.error).toBeNull()
    const boxId = (result.data as { created_box_ids: string[] }).created_box_ids[0]
    const rows = await readRows(
      `MATCH (:Box {id: $boxId})<-[:IN_BOX]-(:Item)-[:HAS_PHOTO]->(p:Photo)
       RETURN p.storage_path AS path, p.asset_id AS assetId`,
      { boxId }
    )
    const byPath: Record<string, unknown> = {}
    rows.forEach((row) => (byPath[row.path as string] = row.assetId ?? null))
    expect(byPath).toEqual({
      [ready.path]: ready.id,
      [foreign.path]: null,
      [deleting.path]: null,
      [deleted.path]: null,
    })
  })
})

describe("media_discard_upload in neo4j mode", () => {
  const discard = (assetId: string) =>
    getBackendRpc(world.service)("media_discard_upload", { p_owner_id: owner, p_asset_id: assetId })

  it("keeps an asset a graph photo references, by id or by the owner's path, and creates no queue row", async () => {
    const byId = await ownAsset()
    const byPath = await ownAsset()
    await graphPhoto(seeded.itemIds["Discard host"], byId.path, byId.id)
    await graphPhoto(seeded.itemIds["Discard host"], byPath.path, null)
    for (const asset of [byId, byPath]) {
      const { data, error } = await discard(asset.id)
      expect(error).toBeNull()
      expect(data).toEqual({ ok: true, data: { assetId: asset.id, discarded: false } })
      expect(await queued(asset.id)).toBe(false)
    }
  })

  it("discards an unreferenced upload through the SQL function", async () => {
    const asset = await ownAsset("pending")
    const { data } = await discard(asset.id)
    expect(data).toEqual({ ok: true, data: { assetId: asset.id, discarded: true } })
    expect(await queued(asset.id)).toBe(true)
  })

  it("queues nothing while the graph does not own storage", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    const asset = await ownAsset("pending")
    const { data } = await discard(asset.id)
    expect(data).toEqual({ ok: true, data: { assetId: asset.id, discarded: false } })
    expect(await queued(asset.id)).toBe(false)
  })

  it("answers not found for another owner's asset", async () => {
    const foreign = await insertAsset(world, other, "item-photos", "pending")
    const { data } = await discard(foreign.id)
    expect(data).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    expect(await queued(foreign.id)).toBe(false)
  })
})
