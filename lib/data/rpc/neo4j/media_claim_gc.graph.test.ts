import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { callGraphRpc, getBackendRpc } from "@/lib/data/rpc"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { runMediaGc } from "@/lib/media/server/gc-worker"
import { queueAssetsIfUnreferencedInGraph } from "./media_gc_graph"
import { cleanupMediaWorld, insertAsset, insertPhoto, setAvatar } from "./media_testing"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

/**
 * The real `media_claim_gc` claims across every account in the shared local
 * database, so these tests never call it: the service client answers that one
 * name with the claims this file staged on its own assets, and passes every
 * other call (`media_complete_gc`, table reads and writes) to the local
 * PostgREST.
 */
const staged = vi.hoisted(() => ({ claims: [] as unknown[], claimCalls: 0 }))
vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  const local = createLocalSupabase("service_role")
  return {
    createSupabaseServiceClient: () => ({
      from: (table: string) => local.from(table),
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name !== "media_claim_gc") return local.rpc(name, args)
        staged.claimCalls++
        return Promise.resolve({ data: { ok: true, data: { assets: staged.claims } }, error: null })
      },
    }),
  }
})

let world: ParityWorld
let owner: string
let seeded: SeededCollection

/** What `media_claim_gc` does to a claimed asset: queue row with a live claim, asset `deleting`. */
async function stageClaim(asset: { id: string; path: string }, bucket = "item-photos") {
  const token = randomUUID()
  await world.pg.query(
    `INSERT INTO public.media_gc_queue (asset_id, claim_token, claim_expires_at, attempt_count)
     VALUES ($1, $2, now() + interval '2 minutes', 1)
     ON CONFLICT (asset_id) DO UPDATE SET claim_token = EXCLUDED.claim_token, claim_expires_at = EXCLUDED.claim_expires_at`,
    [asset.id, token]
  )
  await world.pg.query("UPDATE public.media_assets SET state = 'deleting' WHERE id = $1", [asset.id])
  return { id: asset.id, bucket, objectPath: asset.path, claimToken: token }
}

/** An asset only a graph photo references: the Postgres row is gone, as for a photo created in neo4j mode. */
async function graphOnlyPhotoAsset(): Promise<{ id: string; path: string }> {
  const asset = await insertAsset(world, owner, "item-photos")
  const photoId = await insertPhoto(world, seeded.itemIds.Item, "https://example.invalid/p.jpg", asset.path, asset.id)
  await world.syncGraph()
  await world.pg.query("DELETE FROM public.photos WHERE id = $1", [photoId])
  // The delete trigger queued it; start from an unqueued asset.
  await world.pg.query("DELETE FROM public.media_gc_queue WHERE asset_id = $1", [asset.id])
  return asset
}

const stateOf = async (id: string) =>
  (await world.pg.query("SELECT state FROM public.media_assets WHERE id = $1", [id])).rows[0].state as string
const queueOf = async (id: string) =>
  (await world.pg.query("SELECT claim_token, next_attempt_at, last_error FROM public.media_gc_queue WHERE asset_id = $1", [id])).rows[0]

beforeAll(async () => {
  world = await createParityWorld({ users: 1 })
  owner = world.owner.id
  seeded = await seedCollection(world, owner, { boxes: [{ name: "Box", items: [{ name: "Item" }] }] })
  await world.syncGraph()
})

afterEach(() => {
  vi.unstubAllEnvs()
  staged.claims = []
  staged.claimCalls = 0
})

afterAll(async () => {
  await cleanupMediaWorld(world)
})

describe("media GC on neo4j without GRAPH_OWNS_STORAGE", () => {
  it("claims nothing, removes nothing and completes nothing", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "false")
    const asset = await insertAsset(world, owner, "item-photos")
    const claim = await stageClaim(asset)
    staged.claims = [claim]

    const claimed = await callGraphRpc("media_claim_gc", { p_limit: 4 })
    expect(claimed.data).toEqual({ ok: true, data: { assets: [] } })
    expect(staged.claimCalls).toBe(0)

    const completed = await callGraphRpc("media_complete_gc", { p_asset_id: claim.id, p_claim_token: claim.claimToken, p_success: true })
    expect(completed.data).toEqual({ ok: false, error: { code: "conflict", status: 409 } })
    expect(await stateOf(asset.id)).toBe("deleting")

    const remove = vi.fn()
    const client = { rpc: vi.fn(), storage: { from: () => ({ remove }) } }
    const counts = await runMediaGc(createMediaGcDependencies(client, getBackendRpc))
    expect(counts).toEqual({ claimed: 0, deleted: 0, retry: 0, deferred: 0 })
    expect(client.rpc).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it("does not queue released assets", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    const asset = await insertAsset(world, owner, "item-photos")
    expect(await queueAssetsIfUnreferencedInGraph([asset.id])).toEqual({ [asset.id]: "storage_not_owned_by_graph" })
    expect(await queueOf(asset.id)).toBeUndefined()
  })
})

describe("media GC on neo4j with GRAPH_OWNS_STORAGE", () => {
  it("skips claimed assets the graph still references and deletes only the rest", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    // An avatar the graph user still names, though Postgres no longer does (synced by the next helper).
    const avatarId = await setAvatar(world, owner)
    const avatarPath = (await world.pg.query("SELECT object_path FROM public.media_assets WHERE id = $1", [avatarId])).rows[0].object_path
    const photoAsset = await graphOnlyPhotoAsset()
    await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = $1", [owner])
    const garbage = await insertAsset(world, owner, "item-photos")
    staged.claims = [
      await stageClaim(photoAsset),
      await stageClaim({ id: avatarId, path: avatarPath }, "avatars"),
      await stageClaim(garbage),
    ]

    const remove = vi.fn().mockResolvedValue({ error: null })
    const local = (await import("@/lib/supabase/service")).createSupabaseServiceClient()
    const client = {
      rpc: (name: string, args: Record<string, unknown>) => ({ abortSignal: () => local.rpc(name, args) }),
      storage: { from: () => ({ remove }) },
    }
    const counts = await runMediaGc(createMediaGcDependencies(client, getBackendRpc))

    expect(counts).toEqual({ claimed: 1, deleted: 1, retry: 0, deferred: 0 })
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([garbage.path])
    expect(await stateOf(garbage.id)).toBe("deleted")
    for (const kept of [photoAsset.id, avatarId]) {
      expect(await stateOf(kept)).toBe("ready")
      const queued = await queueOf(kept)
      expect(queued.claim_token).toBeNull()
      expect(queued.last_error).toBe("graph_referenced")
      expect(new Date(queued.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000)
    }
  })

  it("queues a released asset only when nothing references it", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const inGraph = await graphOnlyPhotoAsset()
    const unreferenced = await insertAsset(world, owner, "item-photos")
    const inPostgres = await insertAsset(world, owner, "item-photos")
    await insertPhoto(world, seeded.itemIds.Item, "https://example.invalid/q.jpg", inPostgres.path, inPostgres.id)

    const outcome = await queueAssetsIfUnreferencedInGraph([inGraph.id, unreferenced.id.toUpperCase(), inPostgres.id, randomUUID(), "nope"])
    expect(outcome[inGraph.id]).toBe("graph_referenced")
    expect(outcome[unreferenced.id]).toBe("queued")
    expect(outcome[inPostgres.id]).toBe("postgres_referenced")
    expect(Object.values(outcome)).toContain("not_found")
    expect(await queueOf(inGraph.id)).toBeUndefined()
    expect(await queueOf(unreferenced.id)).toBeDefined()
    expect(await queueOf(inPostgres.id)).toBeUndefined()
  })
})
