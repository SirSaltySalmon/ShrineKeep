import { describe, expect, it, vi } from "vitest"
import { drainMediaGc, rejectWorkerRequest, runMediaGc } from "./gc-worker"

const id = "81000000-0000-4000-8000-000000000001"
const token = "81000000-0000-4000-8000-000000000002"
const asset = { id, claimToken: token, bucket: "item-photos", objectPath: `${id}/items/a.jpg` }
function dependencies(assets: unknown[] = [asset]) {
  return {
    rpc: vi
      .fn()
      .mockResolvedValueOnce({ data: { ok: true, data: { assets } }, error: null })
      .mockResolvedValue({ data: { ok: true }, error: null }),
    remove: vi.fn().mockResolvedValue({ error: null }),
  }
}

describe("durable media GC consumer", () => {
  it("deletes through Storage before fenced completion", async () => {
    const deps = dependencies()
    expect(await runMediaGc(deps)).toEqual({ claimed: 1, examined: 1, deleted: 1, retry: 0, deferred: 0 })
    expect(deps.rpc).toHaveBeenNthCalledWith(1, "media_claim_gc", { p_limit: 4 }, expect.any(AbortSignal))
    expect(deps.remove).toHaveBeenCalledWith("item-photos", asset.objectPath, expect.any(AbortSignal))
    expect(deps.rpc).toHaveBeenNthCalledWith(
      2,
      "media_complete_gc",
      { p_asset_id: id, p_claim_token: token, p_success: true },
      expect.any(AbortSignal)
    )
    expect(deps.remove.mock.invocationCallOrder[0]).toBeLessThan(deps.rpc.mock.invocationCallOrder[1])
  })
  it("records retry without marking deleted when Storage fails", async () => {
    const deps = dependencies()
    deps.remove.mockRejectedValue(new Error("sensitive storage path"))
    expect(await runMediaGc(deps)).toEqual({ claimed: 1, examined: 1, deleted: 0, retry: 1, deferred: 0 })
    expect(deps.rpc.mock.calls[1][1]).toEqual({ p_asset_id: id, p_claim_token: token, p_success: false })
  })
  it("leaves uncertain completion recoverable by lease expiry", async () => {
    const deps = dependencies()
    deps.rpc.mockResolvedValue({ data: null, error: "db down" })
    expect(await runMediaGc(deps)).toEqual({ claimed: 1, examined: 1, deleted: 0, retry: 0, deferred: 1 })
  })
  it("does not start deletion after the invocation deadline", async () => {
    const deps = dependencies()
    const controller = new AbortController()
    controller.abort()
    expect((await runMediaGc(deps, controller.signal)).deferred).toBe(1)
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.rpc).toHaveBeenCalledTimes(1)
  })
  it.each([
    [{ ...asset, bucket: "other" }],
    [{ ...asset, objectPath: `${id}/../other` }],
    [{ ...asset, claimToken: "invalid" }],
    [asset, asset, asset, asset, asset],
  ])("rejects malformed or oversized claims before any deletion", async (...assets) => {
    const deps = dependencies(assets)
    await expect(runMediaGc(deps)).rejects.toThrow("invalid_claim")
    expect(deps.remove).not.toHaveBeenCalled()
  })
  it("caps concurrent deletion at the four-asset claim batch", async () => {
    const deps = dependencies([asset, asset, asset, asset])
    let active = 0
    let peak = 0
    deps.remove.mockImplementation(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return { error: null }
    })
    expect((await runMediaGc(deps)).deleted).toBe(4)
    expect(peak).toBe(4)
  })
})

describe("claim batch options", () => {
  it("passes the batch size and owner scope and accepts up to that many claims", async () => {
    const deps = dependencies([asset, asset, asset, asset, asset])
    const owner = "81000000-0000-4000-8000-0000000000aa"
    expect((await runMediaGc(deps, undefined, { limit: 5, onlyOwner: owner })).deleted).toBe(5)
    expect(deps.rpc.mock.calls[0][1]).toEqual({ p_limit: 5, p_only_owner: owner })
  })
  it("reports claims the graph held back as examined", async () => {
    const deps = {
      rpc: vi.fn().mockResolvedValue({ data: { ok: true, data: { assets: [], examined: 3 } }, error: null }),
      remove: vi.fn(),
    }
    expect(await runMediaGc(deps)).toEqual({ claimed: 0, examined: 3, deleted: 0, retry: 0, deferred: 0 })
  })
})

describe("drainMediaGc", () => {
  function queue(batches: Array<{ assets: unknown[]; examined?: number }>) {
    const rpc = vi.fn(async (name: string) => {
      if (name !== "media_claim_gc") return { data: { ok: true }, error: null }
      const next = batches.shift() ?? { assets: [] }
      return { data: { ok: true, data: next }, error: null }
    })
    return { rpc, remove: vi.fn().mockResolvedValue({ error: null }) }
  }
  it("keeps claiming while batches examine something, then stops on an empty one", async () => {
    const deps = queue([{ assets: [asset] }, { assets: [], examined: 2 }, { assets: [asset] }])
    const result = await drainMediaGc(deps, { budgetMs: 10_000, limit: 10 })
    expect(result).toMatchObject({ batches: 4, claimed: 2, examined: 4, deleted: 2 })
    expect(result.failed).toBeUndefined()
  })
  it("respects the time budget", async () => {
    let clock = 0
    const deps = queue([{ assets: [asset] }, { assets: [asset] }, { assets: [asset] }])
    deps.remove.mockImplementation(async () => {
      clock += 600
      return { error: null }
    })
    // 6 s budget, 0.6 s per batch: a third batch would start with under 5 s left.
    const result = await drainMediaGc(deps, { budgetMs: 6_000, now: () => clock })
    expect(result.batches).toBe(2)
    expect(deps.remove).toHaveBeenCalledTimes(2)
  })
  it("passes the owner scope to every batch", async () => {
    const owner = "81000000-0000-4000-8000-0000000000aa"
    const deps = queue([{ assets: [asset] }])
    await drainMediaGc(deps, { budgetMs: 10_000, onlyOwner: owner })
    const claimCalls = deps.rpc.mock.calls.filter((call) => call[0] === "media_claim_gc")
    expect(claimCalls).toHaveLength(2)
    claimCalls.forEach((call) => expect((call as unknown[])[1]).toMatchObject({ p_only_owner: owner }))
  })
  it("stops and reports a failed batch", async () => {
    const deps = { rpc: vi.fn().mockResolvedValue({ data: null, error: "down" }), remove: vi.fn() }
    expect(await drainMediaGc(deps, { budgetMs: 10_000 })).toMatchObject({ batches: 0, failed: true })
  })
})

describe("worker invocation boundary", () => {
  const secret = "s".repeat(32)
  it("rejects missing configuration, bad secrets and browser methods", async () => {
    expect((await rejectWorkerRequest(new Request("https://worker.test", { method: "POST" }), undefined))?.status).toBe(
      503
    )
    expect(
      (
        await rejectWorkerRequest(
          new Request("https://worker.test", { method: "POST", headers: { Authorization: "Bearer public-key" } }),
          secret
        )
      )?.status
    ).toBe(401)
    expect((await rejectWorkerRequest(new Request("https://worker.test"), secret))?.status).toBe(405)
  })
  it("lets the right bearer through", async () => {
    expect(
      await rejectWorkerRequest(
        new Request("https://worker.test", { method: "POST", headers: { Authorization: `Bearer ${secret}` } }),
        secret
      )
    ).toBeNull()
  })
})
