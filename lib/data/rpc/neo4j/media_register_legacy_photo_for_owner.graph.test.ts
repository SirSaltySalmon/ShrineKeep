import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { callGraphRpc } from "@/lib/data/rpc"
import { cleanupMediaWorld, insertAsset, insertPhoto } from "./media_testing"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

let world: ParityWorld
let owner: string, stranger: string
let seeded: SeededCollection

async function photosOf(
  itemName: string
): Promise<{ id: string; storage_path: string | null; asset_id: string | null }[]> {
  const result = await world.pg.query(
    "SELECT id::text, storage_path, asset_id::text FROM public.photos WHERE item_id = $1 ORDER BY id",
    [seeded.itemIds[itemName]]
  )
  return result.rows
}

async function graphPhoto(photoId: string) {
  const rows = await readRows(
    "MATCH (:User {id: $owner})-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo {id: $photoId}) RETURN p.asset_id AS assetId, p.storage_path AS storagePath",
    { owner, photoId }
  )
  return rows[0]
}

async function graphRevision(): Promise<string> {
  const rows = await readRows("MATCH (u:User {id: $owner}) RETURN toString(u.sharing_revision) AS revision", { owner })
  return rows[0].revision as string
}

beforeAll(async () => {
  world = await createParityWorld({ users: 2 })
  ;[owner, stranger] = world.users.map((user) => user.id)
  seeded = await seedCollection(world, owner, {
    boxes: [
      {
        name: "Shelf",
        items: [
          { name: "Legacy", photos: 1 },
          { name: "GraphOnly", photos: 1 },
          { name: "Registered", photos: 0 },
          { name: "External", photos: 0 },
          { name: "ForStranger", photos: 1 },
        ],
      },
    ],
  })
  const asset = await insertAsset(world, owner, "item-photos")
  await insertPhoto(world, seeded.itemIds.Registered, "https://example.invalid/r.jpg", asset.path, asset.id)
  await insertPhoto(world, seeded.itemIds.External, "https://images.example.com/e.jpg", null, null)
  await world.syncGraph()
})

afterAll(async () => {
  await cleanupMediaWorld(world)
})

describe("media_register_legacy_photo_for_owner on neo4j", () => {
  it("registers through Postgres and copies the asset onto the graph photo, once", async () => {
    const [photo] = await photosOf("Legacy")
    expect(photo.asset_id).toBeNull()
    const before = await graphRevision()

    const first = await callGraphRpc("media_register_legacy_photo_for_owner", {
      p_actor_id: owner,
      p_photo_id: photo.id,
    })
    expect(first.error).toBeNull()
    const assetId = (first.data as { data: { assetId: string } }).data.assetId
    expect(first.data).toEqual({ ok: true, data: { assetId, state: "ready" } })

    // Postgres holds the reference too, so no GC sweep can collect the file.
    const [after] = await photosOf("Legacy")
    expect(after.asset_id).toBe(assetId)
    expect(await graphPhoto(photo.id)).toEqual({ assetId, storagePath: after.storage_path })
    const bumped = await graphRevision()
    expect(BigInt(bumped)).toBeGreaterThan(BigInt(before))

    const again = await callGraphRpc("media_register_legacy_photo_for_owner", {
      p_actor_id: owner,
      p_photo_id: photo.id,
    })
    expect(again.data).toEqual({ ok: true, data: { assetId, state: "ready" } })
    expect(await graphRevision()).toBe(bumped)

    // Owner delivery now signs it, from either store.
    const args = { p_kind: "photo", p_reference_id: photo.id, p_actor_id: owner }
    const graph = await callGraphRpc("media_authorize_owner_reference", args)
    const sql = await world.service.rpc("media_authorize_owner_reference", args)
    expect(graph.data).toEqual(sql.data)
    expect((graph.data as { ok: boolean }).ok).toBe(true)
  })

  it("does not register a photo that exists only in the graph", async () => {
    const [photo] = await photosOf("GraphOnly")
    await world.pg.query("DELETE FROM public.photos WHERE id = $1", [photo.id])
    const result = await callGraphRpc("media_register_legacy_photo_for_owner", {
      p_actor_id: owner,
      p_photo_id: photo.id,
    })
    expect(result.data).toEqual({ ok: false, error: { code: "not_found", status: 404 } })
    const assets = await world.pg.query("SELECT 1 FROM public.media_assets WHERE object_path = $1", [
      photo.storage_path,
    ])
    expect(assets.rowCount).toBe(0)
    expect((await graphPhoto(photo.id)).assetId).toBeNull()
  })

  it("answers an already registered photo as the SQL function does", async () => {
    const [photo] = await photosOf("Registered")
    const args = { p_actor_id: owner, p_photo_id: photo.id }
    const graph = await callGraphRpc("media_register_legacy_photo_for_owner", args)
    const sql = await world.service.rpc("media_register_legacy_photo_for_owner", args)
    expect(graph.data).toEqual(sql.data)
    expect(graph.data).toEqual({ ok: true, data: { assetId: photo.asset_id, state: "ready" } })
  })

  it("answers external photos, other actors and bad input as the SQL function does", async () => {
    const [external] = await photosOf("External")
    const [forStranger] = await photosOf("ForStranger")
    for (const args of [
      { p_actor_id: owner, p_photo_id: external.id },
      { p_actor_id: stranger, p_photo_id: forStranger.id },
      { p_actor_id: null, p_photo_id: forStranger.id },
      { p_actor_id: owner, p_photo_id: null },
      { p_actor_id: owner, p_photo_id: "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f" },
    ]) {
      const graph = await callGraphRpc("media_register_legacy_photo_for_owner", args)
      const sql = await world.service.rpc("media_register_legacy_photo_for_owner", args)
      expect(graph.error).toBeNull()
      expect(graph.data, JSON.stringify(args)).toEqual(sql.data)
    }
    expect((await photosOf("ForStranger"))[0].asset_id).toBeNull()
    const malformed = { p_actor_id: owner, p_photo_id: "nope" }
    expect((await callGraphRpc("media_register_legacy_photo_for_owner", malformed)).error).not.toBeNull()
    expect((await world.service.rpc("media_register_legacy_photo_for_owner", malformed)).error).not.toBeNull()
  })
})
