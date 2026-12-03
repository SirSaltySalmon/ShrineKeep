import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld } from "@/lib/graph/testing/world"
import { createLocalSupabase } from "@/lib/graph/testing/local-supabase"
import { callGraphRpc, getBackendRpc } from "@/lib/data/rpc"
import { purgeAccountGraph } from "@/lib/data/account"
import { writeRows } from "@/lib/graph/tx"
import { createMediaGcDependencies } from "@/lib/media/server/gc-deps"
import { drainMediaGc } from "@/lib/media/server/gc-worker"
import { reconcileMediaAssets, ReconcileBreakerError } from "@/lib/media/server/reconcile"
import { deleteUserStorage, detachGraphPhotos } from "@/lib/moderation/delete-user-storage"
import { QUARANTINE_SECONDS } from "./media_claim_gc"
import { queueAssetsIfUnreferencedInGraph, setCutoverMarkerCheckForTesting } from "./media_gc_graph"
import {
  backdateAsset,
  cleanupMediaWorld,
  insertAsset,
  insertGraphPhoto,
  insertPhoto,
  setAvatar,
} from "./media_testing"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

/**
 * Real SQL (`media_claim_gc_queued` and friends) on the shared local database,
 * always scoped to this file's own accounts with `p_only_owner`; the unscoped
 * claim is never called. Storage is a stub. The cutover-marker check is
 * injected, so nothing is written to the shared graph's marker.
 */
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: () => createLocalSupabase("service_role") }))
// The media handlers reach the service client through a lazy import, which
// vitest sometimes resolves to the real module when parallel completions race
// on it. Answer it here as well.
vi.mock("./media_shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./media_shared")>()),
  mediaServiceClient: async () => createLocalSupabase("service_role"),
}))

/** Makes the claim handler's graph question fail, as when Neo4j is unreachable. */
const graphFault = vi.hoisted(() => ({ on: false }))
vi.mock("./media_gc_graph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./media_gc_graph")>()
  return {
    ...actual,
    graphReferencedAssets: (...args: Parameters<typeof actual.graphReferencedAssets>) =>
      graphFault.on ? Promise.reject(new Error("graph down")) : actual.graphReferencedAssets(...args),
  }
})

const service = createLocalSupabase("service_role")
let world: ParityWorld
let owner: string
let other: string
let ownerItem: string
let otherItem: string

type Claim = { id: string; bucket: string; objectPath: string; claimToken: string }

async function claim(onlyOwner = owner): Promise<{ assets: Claim[]; examined: number }> {
  const result = await callGraphRpc("media_claim_gc", { p_limit: 50, p_only_owner: onlyOwner })
  expect(result.error).toBeNull()
  expect(result.data.ok).toBe(true)
  return result.data.data
}

/** Worker dependencies on the real routed RPCs, with Storage stubbed. */
function worker() {
  const remove = vi.fn(async (_paths: string[]) => ({ error: null }))
  const client = { rpc: service.rpc.bind(service), storage: { from: () => ({ remove }) } }
  return { remove, client, deps: createMediaGcDependencies(client as never, getBackendRpc) }
}

const stateOf = async (id: string) =>
  (await world.pg.query("SELECT state FROM public.media_assets WHERE id = $1", [id])).rows[0]?.state as
    string | undefined
const queueOf = async (id: string) =>
  (
    await world.pg.query(
      "SELECT claim_token, next_attempt_at, last_error, restore_state FROM public.media_gc_queue WHERE asset_id = $1",
      [id]
    )
  ).rows[0] as
    | { claim_token: string | null; next_attempt_at: Date; last_error: string | null; restore_state: string | null }
    | undefined
const makeDue = (id: string) =>
  world.pg.query("UPDATE public.media_gc_queue SET next_attempt_at = now() WHERE asset_id = $1", [id])
const enqueue = (id: string) =>
  world.pg.query("INSERT INTO public.media_gc_queue (asset_id) VALUES ($1) ON CONFLICT DO NOTHING", [id])

/** An asset only a graph photo references (the Postgres row is gone), unqueued. */
async function graphOnlyPhotoAsset(): Promise<{ id: string; path: string }> {
  const asset = await insertAsset(world, owner, "item-photos")
  await insertGraphPhoto(ownerItem, { assetId: asset.id, storagePath: asset.path })
  return asset
}

beforeEach(async () => {
  vi.stubEnv("DATA_BACKEND", "neo4j")
  vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
  setCutoverMarkerCheckForTesting(async () => true)
  world = await createParityWorld({ users: 2 })
  owner = world.users[0].id
  other = world.users[1].id
  ownerItem = (await seedCollection(world, owner, { boxes: [{ name: "Box", items: [{ name: "Item" }] }] })).itemIds.Item
  otherItem = (await seedCollection(world, other, { boxes: [{ name: "Box", items: [{ name: "Item" }] }] })).itemIds.Item
  await world.syncGraph()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  setCutoverMarkerCheckForTesting(null)
  await cleanupMediaWorld(world)
})

afterAll(() => {
  setCutoverMarkerCheckForTesting(null)
})

describe("neo4j media claim: the graph is the authority", () => {
  it("(1) does not claim an unqueued graph-only ready asset, however old", async () => {
    const asset = await graphOnlyPhotoAsset()
    await backdateAsset(world, asset.id, "2 hours")
    expect(await claim()).toEqual({ assets: [], examined: 0 })
    expect(await stateOf(asset.id)).toBe("ready")
    expect(await queueOf(asset.id)).toBeUndefined()
  })

  it("(2) releases a graph-referenced asset queued by media_discard_upload, without deleting it", async () => {
    const asset = await graphOnlyPhotoAsset()
    const discarded = await service.rpc("media_discard_upload", { p_owner_id: owner, p_asset_id: asset.id })
    expect(discarded.data).toMatchObject({ ok: true, data: { discarded: true } })
    expect(await queueOf(asset.id)).toBeDefined()

    const { remove, deps } = worker()
    const drained = await drainMediaGc(deps, { budgetMs: 30_000, limit: 10, onlyOwner: owner })
    expect(drained).toMatchObject({ claimed: 0, examined: 1, deleted: 0 })
    expect(remove).not.toHaveBeenCalled()
    expect(await stateOf(asset.id)).toBe("ready")
    expect(await queueOf(asset.id)).toBeUndefined()
  })

  it("(3) quarantines an unreferenced ready asset, then hands it out on a later claim", async () => {
    const asset = await insertAsset(world, owner, "item-photos")
    expect(await queueAssetsIfUnreferencedInGraph([asset.id])).toEqual({ [asset.id]: "queued" })

    expect(await claim()).toEqual({ assets: [], examined: 1 })
    expect(await stateOf(asset.id)).toBe("deleting")
    const quarantined = await queueOf(asset.id)
    expect(quarantined).toMatchObject({ claim_token: null, last_error: "quarantine", restore_state: "ready" })
    const wait = new Date(quarantined!.next_attempt_at).getTime() - Date.now()
    expect(wait).toBeGreaterThan((QUARANTINE_SECONDS - 60) * 1000)
    // Not due yet: nothing to claim.
    expect(await claim()).toEqual({ assets: [], examined: 0 })

    await makeDue(asset.id)
    const { remove, deps } = worker()
    const drained = await drainMediaGc(deps, { budgetMs: 30_000, limit: 10, onlyOwner: owner })
    expect(drained).toMatchObject({ claimed: 1, deleted: 1 })
    expect(remove).toHaveBeenCalledWith([asset.path])
    expect(await stateOf(asset.id)).toBe("deleted")
  })

  it("(3b) releases a quarantined asset the graph references again by the second check, back to ready", async () => {
    const asset = await insertAsset(world, owner, "item-photos")
    await enqueue(asset.id)
    expect(await claim()).toEqual({ assets: [], examined: 1 })
    expect(await stateOf(asset.id)).toBe("deleting")
    await insertGraphPhoto(ownerItem, { assetId: asset.id, storagePath: asset.path })
    await makeDue(asset.id)
    expect(await claim()).toEqual({ assets: [], examined: 1 })
    expect(await stateOf(asset.id)).toBe("ready")
    expect(await queueOf(asset.id)).toBeUndefined()
  })

  it("(4) hands out an abandoned pending upload immediately", async () => {
    const asset = await insertAsset(world, owner, "item-photos", "pending")
    await backdateAsset(world, asset.id, "2 hours")
    const fresh = await insertAsset(world, owner, "item-photos", "pending")
    const { assets } = await claim()
    expect(assets.map((entry) => entry.id)).toEqual([asset.id])
    expect(await stateOf(fresh.id)).toBe("pending")
  })

  it("(5) recovers an unqueued deleting asset", async () => {
    const asset = await insertAsset(world, owner, "item-photos", "deleting")
    const { remove, deps } = worker()
    const drained = await drainMediaGc(deps, { budgetMs: 30_000, limit: 10, onlyOwner: owner })
    expect(drained).toMatchObject({ claimed: 1, deleted: 1 })
    expect(remove).toHaveBeenCalledWith([asset.path])
    expect(await stateOf(asset.id)).toBe("deleted")
  })

  it("(6) a path-only reference under the owner blocks deletion; the same path under another user does not", async () => {
    const mine = await insertAsset(world, owner, "item-photos")
    const theirs = await insertAsset(world, owner, "item-photos")
    await insertGraphPhoto(ownerItem, { assetId: null, storagePath: mine.path })
    await insertGraphPhoto(otherItem, { assetId: null, storagePath: theirs.path })
    await enqueue(mine.id)
    await enqueue(theirs.id)

    expect(await claim()).toEqual({ assets: [], examined: 2 })
    expect(await stateOf(mine.id)).toBe("ready")
    expect(await queueOf(mine.id)).toBeUndefined()
    // Not referenced as far as the graph is concerned: quarantined on the way to deletion.
    expect(await stateOf(theirs.id)).toBe("deleting")
    expect((await queueOf(theirs.id))?.last_error).toBe("quarantine")
  })

  it("(7) a stale graph User.avatar_asset_id does not block; avatars are decided by Postgres", async () => {
    const avatarId = await setAvatar(world, owner)
    await world.syncGraph()
    const named = await writeRows("MATCH (u:User {id: $id}) RETURN u.avatar_asset_id AS avatar", { id: owner })
    expect(named[0].avatar).toBe(avatarId)
    // Postgres drops the avatar (the trigger queues it); the graph still names it.
    await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = $1", [owner])
    expect(await queueOf(avatarId)).toBeDefined()

    const { assets } = await claim()
    expect(assets.map((entry) => entry.id)).toEqual([avatarId])
  })

  it("(8) HEADLINE: after purgeAccountGraph, deleteUserStorage removes the owner's files and leaves a copy another user's graph references", async () => {
    const own = await insertAsset(world, owner, "item-photos")
    const shared = await insertAsset(world, owner, "item-photos")
    const avatarId = await setAvatar(world, owner)
    await world.syncGraph()
    await insertGraphPhoto(ownerItem, { assetId: own.id, storagePath: own.path })
    await insertGraphPhoto(ownerItem, { assetId: shared.id, storagePath: shared.path })
    // A copy of the owner's photo in the second user's collection shares the file.
    await insertGraphPhoto(otherItem, { assetId: shared.id, storagePath: shared.path })
    const bystander = await insertAsset(world, other, "item-photos")
    await insertGraphPhoto(otherItem, { assetId: bystander.id, storagePath: bystander.path })

    // Account deletion: the graph first, then the account row, then storage.
    await purgeAccountGraph(owner)
    expect(await writeRows("MATCH (u:User {id: $id}) RETURN u.id AS id", { id: owner })).toHaveLength(0)
    await world.pg.query("DELETE FROM auth.users WHERE id = $1", [owner])

    const { remove, client } = worker()
    const counts = await deleteUserStorage(client as never, owner)
    expect(counts.skipped).toBeUndefined()

    const removed = remove.mock.calls.map((call) => call[0][0]).sort()
    expect(removed).toEqual(
      [
        own.path,
        (await world.pg.query("SELECT object_path FROM public.media_assets WHERE id = $1", [avatarId])).rows[0]
          .object_path,
      ].sort()
    )
    expect(await stateOf(own.id)).toBe("deleted")
    expect(await stateOf(avatarId)).toBe("deleted")
    expect(await stateOf(shared.id)).toBe("ready")
    expect(await queueOf(shared.id)).toBeUndefined()
    expect(await stateOf(bystander.id)).toBe("ready")
    expect(await queueOf(bystander.id)).toBeUndefined()
  })

  it("moderator purge of a live account: detaching the graph photos lets the files go through quarantine", async () => {
    const asset = await graphOnlyPhotoAsset()
    expect(await detachGraphPhotos(owner)).toBe(1)
    const { remove, client } = worker()
    await deleteUserStorage(client as never, owner)
    expect(remove).not.toHaveBeenCalled()
    expect(await stateOf(asset.id)).toBe("deleting")
    expect((await queueOf(asset.id))?.last_error).toBe("quarantine")
  })

  it("releases the item-photo claims when the graph cannot be asked, and leaves avatar claims queued", async () => {
    const asset = await insertAsset(world, owner, "item-photos")
    const pending = await insertAsset(world, owner, "item-photos", "pending")
    await backdateAsset(world, pending.id, "2 hours")
    await enqueue(asset.id)
    const avatarId = await setAvatar(world, owner)
    await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = $1", [owner])
    graphFault.on = true
    const result = await callGraphRpc("media_claim_gc", { p_limit: 50, p_only_owner: owner }).finally(() => {
      graphFault.on = false
    })
    expect(result.error).toMatchObject({ message: "graph down" })
    expect(await stateOf(asset.id)).toBe("ready")
    expect(await stateOf(pending.id)).toBe("pending")
    expect(await queueOf(asset.id)).toBeUndefined()
    // Its claim expires and the next run takes it again; its queue row is not dropped.
    expect((await queueOf(avatarId))?.claim_token).not.toBeNull()
  })

  it("quarantines a ready asset whose claim was cut off before its quarantine", async () => {
    const asset = await insertAsset(world, owner, "item-photos")
    await enqueue(asset.id)
    // A claim that never reached the graph check (the function stopped), then expired.
    const raw = await service.rpc("media_claim_gc_queued", { p_limit: 50, p_only_owner: owner })
    expect(raw.data.data.assets).toHaveLength(1)
    await world.pg.query(
      "UPDATE public.media_gc_queue SET claim_expires_at = now() - interval '1 second' WHERE asset_id = $1",
      [asset.id]
    )
    expect(await stateOf(asset.id)).toBe("deleting")

    expect(await claim()).toEqual({ assets: [], examined: 1 })
    expect((await queueOf(asset.id))?.last_error).toBe("quarantine")
    await makeDue(asset.id)
    expect((await claim()).assets.map((entry) => entry.id)).toEqual([asset.id])
  })

  it("puts a graph-referenced pending asset to ready, so it is not claimed again", async () => {
    const asset = await insertAsset(world, owner, "item-photos", "pending")
    await backdateAsset(world, asset.id, "2 hours")
    await insertGraphPhoto(ownerItem, { assetId: null, storagePath: asset.path })
    expect(await claim()).toEqual({ assets: [], examined: 1 })
    expect(await stateOf(asset.id)).toBe("ready")
    expect(await claim()).toEqual({ assets: [], examined: 0 })
  })
})

describe("reconcile", () => {
  it("(9) queues only unreferenced ready item photos older than the cutoff", async () => {
    const stale = await insertAsset(world, owner, "item-photos")
    const used = await insertAsset(world, owner, "item-photos")
    const recent = await insertAsset(world, owner, "item-photos")
    const pathOnly = await insertAsset(world, owner, "item-photos")
    for (const asset of [stale, used, pathOnly]) await backdateAsset(world, asset.id, "2 days")
    await insertGraphPhoto(ownerItem, { assetId: used.id, storagePath: used.path })
    await insertGraphPhoto(ownerItem, { assetId: null, storagePath: pathOnly.path })

    const result = await reconcileMediaAssets(service, { onlyOwner: owner, pageSize: 2 })
    expect(result).toEqual({ scanned: 3, referenced: 2, queued: 1, complete: true })
    expect(await queueOf(stale.id)).toBeDefined()
    for (const kept of [used, recent, pathOnly]) expect(await queueOf(kept.id)).toBeUndefined()

    // Starting mid-way, the pass wraps around and still sees every asset once.
    const middle = [stale.id, used.id, pathOnly.id].sort()[1]
    expect(await reconcileMediaAssets(service, { onlyOwner: owner, pageSize: 1, startAfter: middle })).toEqual({
      scanned: 3,
      referenced: 2,
      queued: 1,
      complete: true,
    })
  })

  it("(10) queues nothing without the cutover marker, or when the breaker trips", async () => {
    const stale = await insertAsset(world, owner, "item-photos")
    const used = await insertAsset(world, owner, "item-photos")
    for (const asset of [stale, used]) await backdateAsset(world, asset.id, "2 days")
    await insertGraphPhoto(ownerItem, { assetId: used.id, storagePath: used.path })

    setCutoverMarkerCheckForTesting(async () => false)
    expect(await reconcileMediaAssets(service, { onlyOwner: owner })).toMatchObject({
      skipped: "graph_does_not_own_storage",
    })
    expect(await claim()).toEqual({ assets: [], examined: 0 })
    expect(await queueAssetsIfUnreferencedInGraph([stale.id])).toEqual({ [stale.id]: "storage_not_owned_by_graph" })
    expect(await queueOf(stale.id)).toBeUndefined()

    setCutoverMarkerCheckForTesting(async () => true)
    await expect(
      reconcileMediaAssets(service, { onlyOwner: owner, maxRatio: 0.1, minCount: 0 })
    ).rejects.toBeInstanceOf(ReconcileBreakerError)
    expect(await queueOf(stale.id)).toBeUndefined()
  })
})

describe("without GRAPH_OWNS_STORAGE", () => {
  it("claims nothing and queues nothing", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "false")
    const asset = await insertAsset(world, owner, "item-photos", "deleting")
    expect(await claim()).toEqual({ assets: [], examined: 0 })
    expect(await stateOf(asset.id)).toBe("deleting")
    expect(await queueAssetsIfUnreferencedInGraph([asset.id])).toEqual({ [asset.id]: "storage_not_owned_by_graph" })
    const completed = await callGraphRpc("media_complete_gc", {
      p_asset_id: asset.id,
      p_claim_token: asset.id,
      p_success: true,
    })
    expect(completed.data).toEqual({ ok: false, error: { code: "conflict", status: 409 } })
  })
})

describe("queueAssetsIfUnreferencedInGraph", () => {
  it("queues a released asset only when nothing references it, in one batch", async () => {
    const inGraph = await graphOnlyPhotoAsset()
    const unreferenced = await insertAsset(world, owner, "item-photos")
    const inPostgres = await insertAsset(world, owner, "item-photos")
    await insertPhoto(world, ownerItem, "https://example.invalid/q.jpg", inPostgres.path, inPostgres.id)
    const missing = "00000000-0000-4000-8000-00000000abcd"

    const outcome = await queueAssetsIfUnreferencedInGraph([
      inGraph.id,
      unreferenced.id.toUpperCase(),
      inPostgres.id,
      missing,
      "nope",
    ])
    expect(outcome).toEqual({
      [inGraph.id]: "graph_referenced",
      [unreferenced.id]: "queued",
      [inPostgres.id]: "postgres_referenced",
      [missing]: "not_found",
    })
    expect(await queueOf(inGraph.id)).toBeUndefined()
    expect(await queueOf(unreferenced.id)).toBeDefined()
    expect(await queueOf(inPostgres.id)).toBeUndefined()
  })
})
