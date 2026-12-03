import { afterEach, describe, expect, it, vi } from "vitest"
import { getBackendRpc } from "@/lib/data/rpc"
import { createMediaGcDependencies } from "./gc-deps"
import { runMediaGc } from "./gc-worker"

const id = "81000000-0000-4000-8000-000000000001"
const token = "81000000-0000-4000-8000-000000000002"
const asset = { id, claimToken: token, bucket: "item-photos", objectPath: `${id}/items/a.jpg` }

/** A supabase-js shaped client whose `rpc(...).abortSignal(signal)` resolves like PostgREST. */
function client() {
  const abortSignal = vi.fn()
  const rpc = vi.fn((name: string) => {
    abortSignal.mockImplementationOnce(async () =>
      name === "media_claim_gc"
        ? { data: { ok: true, data: { assets: [asset] } }, error: null }
        : { data: { ok: true }, error: null }
    )
    return { abortSignal }
  })
  const remove = vi.fn().mockResolvedValue({ error: null })
  return { rpc, abortSignal, remove, storage: { from: vi.fn(() => ({ remove })) } }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("createMediaGcDependencies", () => {
  it("routes through getBackendRpc by default; supabase mode calls Postgres with the abort signal", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const fake = client()
    expect(await runMediaGc(createMediaGcDependencies(fake))).toEqual({
      claimed: 1,
      examined: 1,
      deleted: 1,
      retry: 0,
      deferred: 0,
    })
    expect(fake.rpc).toHaveBeenNthCalledWith(1, "media_claim_gc", { p_limit: 4 })
    expect(fake.rpc).toHaveBeenNthCalledWith(2, "media_complete_gc", {
      p_asset_id: id,
      p_claim_token: token,
      p_success: true,
    })
    expect(fake.abortSignal).toHaveBeenCalledTimes(2)
    expect(fake.abortSignal.mock.calls[0][0]).toBeInstanceOf(AbortSignal)
    expect(fake.storage.from).toHaveBeenCalledWith("item-photos")
    expect(fake.remove).toHaveBeenCalledWith([asset.objectPath])
  })

  it("routed through getBackendRpc in supabase mode, still calls exactly what it calls today", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const fake = client()
    expect(await runMediaGc(createMediaGcDependencies(fake, getBackendRpc))).toEqual({
      claimed: 1,
      examined: 1,
      deleted: 1,
      retry: 0,
      deferred: 0,
    })
    expect(fake.rpc.mock.calls.map((call) => call[0])).toEqual(["media_claim_gc", "media_complete_gc"])
    expect(fake.abortSignal).toHaveBeenCalledTimes(2)
    expect(fake.remove).toHaveBeenCalledTimes(1)
  })

  it("in neo4j mode without GRAPH_OWNS_STORAGE claims nothing, removes nothing and completes nothing", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "false")
    const fake = client()
    expect(await runMediaGc(createMediaGcDependencies(fake))).toEqual({
      claimed: 0,
      examined: 0,
      deleted: 0,
      retry: 0,
      deferred: 0,
    })
    expect(fake.rpc).not.toHaveBeenCalled()
    expect(fake.storage.from).not.toHaveBeenCalled()
    expect(fake.remove).not.toHaveBeenCalled()
  })

  it("stops waiting for a routed call at the deadline", async () => {
    const fake = client()
    const never = new Promise<{ data: unknown; error: unknown }>(() => {})
    const deps = createMediaGcDependencies(fake, () => () => never)
    const controller = new AbortController()
    const pending = deps.rpc("media_claim_gc", { p_limit: 4 }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow("deadline")
    await expect(deps.rpc("media_claim_gc", { p_limit: 4 }, controller.signal)).rejects.toThrow("deadline")
  })
})
