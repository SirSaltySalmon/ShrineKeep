import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserStorage } from "./delete-user-storage"

const { mockRunMediaGc } = vi.hoisted(() => ({ mockRunMediaGc: vi.fn() }))

vi.mock("@/lib/media/server/gc-worker", () => ({ runMediaGc: mockRunMediaGc }))
vi.mock("@/lib/media/server/gc-deps", () => ({ createMediaGcDependencies: vi.fn(() => ({})) }))

function client() {
  const rpc = vi.fn().mockResolvedValue({
    data: { ok: true, data: { itemPhotosQueued: 2, avatarsQueued: 1 } },
    error: null,
  })
  return { supabase: { rpc } as never, rpc }
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

describe("deleteUserStorage", () => {
  const env = { backend: process.env.DATA_BACKEND, owns: process.env.GRAPH_OWNS_STORAGE }

  beforeEach(() => {
    vi.clearAllMocks()
    mockRunMediaGc.mockResolvedValueOnce({ claimed: 3, deleted: 3 }).mockResolvedValue({ claimed: 0, deleted: 0 })
  })
  afterEach(() => {
    restoreEnv("DATA_BACKEND", env.backend)
    restoreEnv("GRAPH_OWNS_STORAGE", env.owns)
  })

  it("queues and drains the owner purge in supabase mode", async () => {
    process.env.DATA_BACKEND = "supabase"
    delete process.env.GRAPH_OWNS_STORAGE
    const { supabase, rpc } = client()
    await expect(deleteUserStorage(supabase, "u1")).resolves.toEqual({ itemPhotosDeleted: 2, avatarsDeleted: 1 })
    expect(rpc).toHaveBeenCalledWith("media_queue_owner_purge", { p_owner_id: "u1" })
  })

  it("queues nothing in neo4j mode while the graph may not delete storage", async () => {
    process.env.DATA_BACKEND = "neo4j"
    delete process.env.GRAPH_OWNS_STORAGE
    const { supabase, rpc } = client()
    await expect(deleteUserStorage(supabase, "u1")).resolves.toEqual({
      itemPhotosDeleted: 0,
      avatarsDeleted: 0,
      skipped: true,
    })
    expect(rpc).not.toHaveBeenCalled()
    expect(mockRunMediaGc).not.toHaveBeenCalled()
  })

  it("purges in neo4j mode once the graph owns storage", async () => {
    process.env.DATA_BACKEND = "neo4j"
    process.env.GRAPH_OWNS_STORAGE = "true"
    const { supabase, rpc } = client()
    await deleteUserStorage(supabase, "u1")
    expect(rpc).toHaveBeenCalledWith("media_queue_owner_purge", { p_owner_id: "u1" })
  })
})
