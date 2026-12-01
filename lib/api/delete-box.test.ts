import { beforeEach, describe, expect, it, vi } from "vitest"
import { BoxMutationError, deleteBoxes } from "./delete-box"

const { mockRpc, mockRemoveUnreferenced, backend, mockEnsureGraphUser, mockFindReferenced } = vi.hoisted(() => ({
  mockRpc: vi.fn(),
  mockRemoveUnreferenced: vi.fn(),
  backend: { value: "supabase" as "supabase" | "neo4j", ownsStorage: true },
  mockEnsureGraphUser: vi.fn(),
  mockFindReferenced: vi.fn(),
}))

vi.mock("@/lib/data/backend", () => ({
  getDataBackend: () => backend.value,
  graphMayDeleteStorage: () => backend.ownsStorage,
}))

// The transport itself is covered by its own tests; here it always reaches the mocked rpc.
vi.mock("@/lib/data/rpc", () => ({
  getBackendRpc: (service: { rpc: (name: string, args: unknown) => unknown }) => (name: string, args: unknown) =>
    service.rpc(name, args),
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

vi.mock("@/lib/data/subtree/photo-references", () => ({
  findGraphReferencedStoragePaths: mockFindReferenced,
}))

vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: () => ({ rpc: mockRpc }),
}))

vi.mock("./photo-storage", () => ({
  removeUnreferencedUnregisteredStorage: mockRemoveUnreferenced,
}))

describe("deleteBoxes", () => {
  const userClient = { from: vi.fn() } as never

  beforeEach(() => {
    vi.clearAllMocks()
    backend.value = "supabase"
    mockRemoveUnreferenced.mockResolvedValue(1)
  })

  it("returns without calling the database for an empty selection", async () => {
    await expect(deleteBoxes(userClient, "user-1", [], "delete-all")).resolves.toEqual({ deletedCount: 0 })
    expect(mockRpc).not.toHaveBeenCalled()
  })

  it("deletes through one RPC and cleans unregistered photos after delete-all", async () => {
    mockRpc.mockResolvedValue({
      data: {
        ok: true,
        data: {
          deletedCount: 1,
          revision: "4",
          photos: [{ id: "photo-1", storage_path: "user-1/items/a.jpg", asset_id: null }],
        },
      },
      error: null,
    })

    await expect(deleteBoxes(userClient, "user-1", ["box-1", "box-1"], "delete-all")).resolves.toEqual({
      deletedCount: 1,
    })
    expect(mockRpc).toHaveBeenCalledWith("sharing_delete_boxes", {
      p_actor_id: "user-1",
      p_box_ids: ["box-1"],
      p_mode: "delete-all",
    })
    expect(mockRemoveUnreferenced).toHaveBeenCalledWith(userClient, "user-1", [
      { id: "photo-1", storage_path: "user-1/items/a.jpg", asset_id: null },
    ])
  })

  it("does not touch storage when moving contents up", async () => {
    mockRpc.mockResolvedValue({
      data: { ok: true, data: { deletedCount: 2, revision: "5", photos: [] } },
      error: null,
    })

    await expect(deleteBoxes(userClient, "user-1", ["box-1", "box-2"], "move-up")).resolves.toEqual({
      deletedCount: 2,
    })
    expect(mockRemoveUnreferenced).not.toHaveBeenCalled()
  })

  it("maps a missing box to a 404 mutation error", async () => {
    mockRpc.mockResolvedValue({
      data: { ok: false, error: { code: "not_found", status: 404 } },
      error: null,
    })

    await expect(deleteBoxes(userClient, "user-1", ["box-1"], "delete-all")).rejects.toMatchObject({
      name: "BoxMutationError",
      code: "not_found",
      status: 404,
    })
    expect(mockRemoveUnreferenced).not.toHaveBeenCalled()
  })
})

describe("deleteBoxes in neo4j mode", () => {
  const mockRemove = vi.fn()
  const userClient = { storage: { from: vi.fn(() => ({ remove: mockRemove })) } }

  beforeEach(() => {
    vi.clearAllMocks()
    backend.value = "neo4j"
    backend.ownsStorage = true
    mockRemove.mockResolvedValue({ error: null })
  })

  it("keeps every blob unless the graph owns storage", async () => {
    backend.ownsStorage = false
    mockRpc.mockResolvedValue({
      data: { ok: true, data: { deletedCount: 1, revision: "9", photos: [{ id: "p1", storage_path: "user-1/items/a.jpg", asset_id: null }] } },
      error: null,
    })
    await expect(deleteBoxes(userClient as never, "user-1", ["box-1"], "delete-all")).resolves.toEqual({ deletedCount: 1 })
    expect(mockFindReferenced).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
  })

  it("ensures the graph user and removes only blobs no remaining graph photo references", async () => {
    mockRpc.mockResolvedValue({
      data: {
        ok: true,
        data: {
          deletedCount: 1,
          revision: "9",
          photos: [
            { id: "p1", storage_path: "user-1/items/gone.jpg", asset_id: null },
            { id: "p2", storage_path: "user-1/items/shared.jpg", asset_id: null },
            { id: "p3", storage_path: "user-1/items/gone.jpg", asset_id: null },
            { id: "p4", storage_path: "user-1/items/registered.jpg", asset_id: "asset-1" },
            { id: "p5", storage_path: "someone-else/items/x.jpg", asset_id: null },
            { id: "p6", storage_path: null, asset_id: null },
          ],
        },
      },
      error: null,
    })
    mockFindReferenced.mockResolvedValue(new Set(["user-1/items/shared.jpg"]))

    await expect(deleteBoxes(userClient as never, "user-1", ["box-1"], "delete-all")).resolves.toEqual({ deletedCount: 1 })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockFindReferenced).toHaveBeenCalledWith("user-1", ["user-1/items/gone.jpg", "user-1/items/shared.jpg"])
    expect(userClient.storage.from).toHaveBeenCalledWith("item-photos")
    expect(mockRemove).toHaveBeenCalledWith(["user-1/items/gone.jpg"])
    expect(mockRemoveUnreferenced).not.toHaveBeenCalled()
  })

  it("keeps every blob when the reference check fails", async () => {
    mockRpc.mockResolvedValue({
      data: { ok: true, data: { deletedCount: 1, revision: "9", photos: [{ id: "p1", storage_path: "user-1/items/a.jpg", asset_id: null }] } },
      error: null,
    })
    mockFindReferenced.mockRejectedValue(new Error("graph down"))
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

    await expect(deleteBoxes(userClient as never, "user-1", ["box-1"], "delete-all")).resolves.toEqual({ deletedCount: 1 })
    expect(mockRemove).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("does not touch storage when moving contents up", async () => {
    mockRpc.mockResolvedValue({ data: { ok: true, data: { deletedCount: 1, revision: "9", photos: [] } }, error: null })
    await deleteBoxes(userClient as never, "user-1", ["box-1"], "move-up")
    expect(mockFindReferenced).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
  })
})

describe("BoxMutationError", () => {
  it("preserves code and status", () => {
    const error = new BoxMutationError("privacy_conflict", 409)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe("privacy_conflict")
    expect(error.status).toBe(409)
  })
})
