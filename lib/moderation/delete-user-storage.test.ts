import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserStorage } from "./delete-user-storage"

const { mockRunMediaGc } = vi.hoisted(() => ({ mockRunMediaGc: vi.fn() }))

vi.mock("@/lib/media/server/gc-worker", () => ({ runMediaGc: mockRunMediaGc }))
vi.mock("@/lib/media/server/gc-deps", () => ({ createMediaGcDependencies: vi.fn(() => ({})) }))
// The graph carries the cutover marker (the second half of "the graph owns storage").
vi.mock("@/lib/graph/cutover-marker", () => ({ hasCutoverMarker: async () => true }))
vi.mock("@/lib/graph/tx", () => ({ LOCK_AND_BUMP_OWNER: "", writeRows: vi.fn() }))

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
    // Unchanged in supabase mode: the existing claim, no owner scope.
    expect(mockRunMediaGc).toHaveBeenCalledWith(expect.anything(), undefined, {})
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
    await deleteUserStorage(supabase, "U1")
    expect(rpc).toHaveBeenCalledWith("media_queue_owner_purge", { p_owner_id: "U1" })
    // Drained through the routed claim, scoped to this owner.
    expect(mockRunMediaGc).toHaveBeenCalledWith(expect.anything(), undefined, { limit: 10, onlyOwner: "u1" })
  })

  it("keeps draining while the graph holds claims back, and stops when nothing was examined", async () => {
    process.env.DATA_BACKEND = "neo4j"
    process.env.GRAPH_OWNS_STORAGE = "true"
    mockRunMediaGc.mockReset()
    mockRunMediaGc
      .mockResolvedValueOnce({ claimed: 0, examined: 4, deleted: 0 })
      .mockResolvedValueOnce({ claimed: 2, examined: 2, deleted: 2 })
      .mockResolvedValue({ claimed: 0, examined: 0, deleted: 0 })
    const { supabase } = client()
    await expect(deleteUserStorage(supabase, "u1")).resolves.toEqual({ itemPhotosDeleted: 2, avatarsDeleted: 1 })
    expect(mockRunMediaGc).toHaveBeenCalledTimes(3)
  })
})
