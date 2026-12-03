import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { releaseGraphPhotos, setMediaReleaseScheduler } from "./index"

const { mockQueue, mockReadRows } = vi.hoisted(() => ({ mockQueue: vi.fn(), mockReadRows: vi.fn() }))
vi.mock("@/lib/data/rpc/neo4j/media_gc_graph", () => ({ queueAssetsIfUnreferencedInGraph: mockQueue }))
vi.mock("@/lib/graph/tx", () => ({ readRows: mockReadRows }))

const USER = "11111111-1111-4111-8111-111111111111"
const OWN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const OWN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const FOREIGN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

/** A registry stand-in: `media_assets` rows, filtered the way the release queries them. */
function registry(rows: { id: string; owner_id: string; bucket: string; object_path: string }[]) {
  const queries: Record<string, unknown>[] = []
  const client = {
    from: (table: string) => {
      expect(table).toBe("media_assets")
      const filters: Record<string, unknown> = {}
      const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          filters[column] = value
          return builder
        },
        in: (column: string, values: unknown[]) => {
          filters[column] = values
          queries.push({ ...filters })
          const data = rows.filter((row) =>
            Object.keys(filters).every((key) => {
              const wanted = filters[key]
              const value = (row as Record<string, unknown>)[key]
              return Array.isArray(wanted) ? wanted.indexOf(value) >= 0 : wanted === value
            })
          )
          return Promise.resolve({
            data: data.map((row) => ({ id: row.id, object_path: row.object_path })),
            error: null,
          })
        },
      }
      return builder
    },
  }
  return { client, queries }
}

let pending: Promise<void>[]

beforeEach(() => {
  vi.clearAllMocks()
  pending = []
  setMediaReleaseScheduler((task) => {
    pending.push(task())
  })
  mockQueue.mockResolvedValue({})
  mockReadRows.mockResolvedValue([])
})

afterEach(() => {
  setMediaReleaseScheduler(null)
  vi.unstubAllEnvs()
})

describe("releaseGraphPhotos", () => {
  it("schedules nothing while the graph does not own storage", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "")
    const service = vi.fn()
    releaseGraphPhotos(USER, [{ asset_id: OWN_A, storage_path: `${USER}/items/a.jpg` }], { service })
    expect(pending).toHaveLength(0)
    expect(service).not.toHaveBeenCalled()
    expect(mockQueue).not.toHaveBeenCalled()
  })

  it("queues the user's own assets by id and by owner-prefixed path, never another owner's", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const { client, queries } = registry([
      { id: OWN_A, owner_id: USER, bucket: "item-photos", object_path: `${USER}/items/a.jpg` },
      { id: OWN_B, owner_id: USER, bucket: "item-photos", object_path: `${USER}/items/b.jpg` },
      { id: FOREIGN, owner_id: "someone-else", bucket: "item-photos", object_path: "someone-else/items/x.jpg" },
    ])
    releaseGraphPhotos(
      USER,
      [
        { asset_id: OWN_A.toUpperCase(), storage_path: `${USER}/items/a.jpg` },
        { asset_id: FOREIGN, storage_path: "someone-else/items/x.jpg" },
        { asset_id: null, storage_path: `${USER}/items/b.jpg` },
        { asset_id: null, storage_path: "someone-else/items/x.jpg" },
        { asset_id: null, storage_path: `${USER}/../escape.jpg` },
        { asset_id: null, storage_path: null },
      ],
      { service: async () => client as never }
    )
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(queries).toEqual([
      { owner_id: USER, id: [OWN_A, FOREIGN] },
      { owner_id: USER, bucket: "item-photos", object_path: [`${USER}/items/b.jpg`] },
    ])
    expect(mockReadRows).toHaveBeenCalledWith(expect.any(String), {
      userId: USER,
      paths: [`${USER}/items/a.jpg`, `${USER}/items/b.jpg`],
    })
    expect(mockQueue).toHaveBeenCalledTimes(1)
    expect(mockQueue.mock.calls[0][0].sort()).toEqual([OWN_A, OWN_B])
    expect(mockQueue.mock.calls[0][1]).toBe(client)
  })

  it("does not queue an asset whose file one of the user's photos still uses by path", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const { client } = registry([
      { id: OWN_A, owner_id: USER, bucket: "item-photos", object_path: `${USER}/items/a.jpg` },
      { id: OWN_B, owner_id: USER, bucket: "item-photos", object_path: `${USER}/items/b.jpg` },
    ])
    mockReadRows.mockResolvedValue([{ path: `${USER}/items/a.jpg` }])
    releaseGraphPhotos(USER, [{ asset_id: OWN_A }, { asset_id: OWN_B }], { service: async () => client as never })
    await Promise.all(pending)
    expect(mockQueue).toHaveBeenCalledWith([OWN_B], client)
  })

  it("does not schedule work for photos with neither an asset nor a path", () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    releaseGraphPhotos(USER, [{ asset_id: null, storage_path: null }, { asset_id: "not-a-uuid" }])
    expect(pending).toHaveLength(0)
  })

  it("swallows and logs failures so the request never sees them", async () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    releaseGraphPhotos(USER, [{ asset_id: OWN_A }], {
      service: async () => {
        throw new Error("registry down")
      },
    })
    await expect(Promise.all(pending)).resolves.toBeDefined()
    expect(mockQueue).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("survives a scheduler that throws", () => {
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    setMediaReleaseScheduler(() => {
      throw new Error("no request scope")
    })
    expect(() => releaseGraphPhotos(USER, [{ asset_id: OWN_A }])).not.toThrow()
    consoleError.mockRestore()
  })
})
