import { describe, expect, it, vi } from "vitest"
import { AccountPurgeError, purgeQueuedAccount } from "./purge-account"

vi.mock("@/lib/data/account", () => ({ purgeAccountGraph: vi.fn() }))
vi.mock("@/lib/moderation/delete-user-storage", () => ({ deleteUserStorage: vi.fn() }))

const USER = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function deps(options: { skipped?: boolean; graphFails?: boolean; storageFails?: boolean; queueError?: string } = {}) {
  const calls: string[] = []
  const eq = vi.fn(async (_column: string, id: string) => {
    calls.push(`queue:${id}`)
    return { error: options.queueError ? { message: options.queueError } : null }
  })
  const is = vi.fn(async () => {
    calls.push("queue:kept")
    return { error: options.queueError ? { message: options.queueError } : null }
  })
  const update = vi.fn(() => ({ eq: vi.fn(() => ({ is })) }))
  const service = { from: vi.fn(() => ({ delete: vi.fn(() => ({ eq })), update })) }
  return {
    calls,
    eq,
    update,
    is,
    service,
    deps: {
      service: service as never,
      purgeGraph: vi.fn(async (id: string) => {
        calls.push(`graph:${id}`)
        if (options.graphFails) throw new Error("graph down")
      }),
      deleteStorage: vi.fn(async (_client: unknown, id: string) => {
        calls.push(`storage:${id}`)
        if (options.storageFails) throw new Error("storage down")
        return options.skipped
          ? { itemPhotosDeleted: 0, avatarsDeleted: 0, skipped: true as const }
          : { itemPhotosDeleted: 3, avatarsDeleted: 1 }
      }),
    },
  }
}

describe("purgeQueuedAccount", () => {
  it("purges the graph, then storage, then removes the queue row", async () => {
    const { calls, deps: d, service } = deps()
    await expect(purgeQueuedAccount(USER, d)).resolves.toEqual({
      itemPhotosDeleted: 3,
      avatarsDeleted: 1,
      storageSkipped: false,
      queueRowDeleted: true,
    })
    expect(calls).toEqual([`graph:${USER}`, `storage:${USER}`, `queue:${USER}`])
    expect(service.from).toHaveBeenCalledWith("sandbox_purge_queue")
  })

  it("keeps the queue row when the storage purge was skipped, marking its graph purged", async () => {
    const { calls, eq, update, is, deps: d } = deps({ skipped: true })
    await expect(purgeQueuedAccount(USER, d)).resolves.toMatchObject({ storageSkipped: true, queueRowDeleted: false })
    expect(calls).toEqual([`graph:${USER}`, `storage:${USER}`, "queue:kept"])
    expect(eq).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith({ graph_purged_at: expect.any(String) })
    expect(is).toHaveBeenCalledWith("graph_purged_at", null)
  })

  it("leaves the queue alone when asked (an account not deleted yet)", async () => {
    const { calls, service, deps: d } = deps()
    await expect(purgeQueuedAccount(USER, { ...d, leaveQueueRow: true })).resolves.toMatchObject({
      itemPhotosDeleted: 3,
      queueRowDeleted: false,
    })
    expect(calls).toEqual([`graph:${USER}`, `storage:${USER}`])
    expect(service.from).not.toHaveBeenCalled()
  })

  it("stops before storage when the graph purge fails", async () => {
    const { calls, deps: d } = deps({ graphFails: true })
    const failure = await purgeQueuedAccount(USER, d).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AccountPurgeError)
    expect((failure as AccountPurgeError).step).toBe("graph")
    expect((failure as AccountPurgeError).message).toBe("graph down")
    expect(calls).toEqual([`graph:${USER}`])
  })

  it("keeps the queue row when the storage purge fails", async () => {
    const { calls, deps: d } = deps({ storageFails: true })
    const failure = await purgeQueuedAccount(USER, d).catch((error: unknown) => error)
    expect((failure as AccountPurgeError).step).toBe("storage")
    expect(calls).toEqual([`graph:${USER}`, `storage:${USER}`])
  })

  it("reports a failed queue delete", async () => {
    const { deps: d } = deps({ queueError: "permission denied" })
    const failure = await purgeQueuedAccount(USER, d).catch((error: unknown) => error)
    expect((failure as AccountPurgeError).step).toBe("queue")
  })
})
