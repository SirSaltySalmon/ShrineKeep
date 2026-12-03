import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { POST } from "./route"

const { mockRequireMutableUser, mockCreateService, mockEnsureGraphUser, mockBackendRpc, service } = vi.hoisted(() => {
  const inFn = vi.fn()
  const service = {
    rpc: vi.fn(),
    from: vi.fn(() => ({ select: () => ({ eq: () => ({ in: inFn }) }) })),
    inFn,
  }
  return {
    mockRequireMutableUser: vi.fn(),
    mockCreateService: vi.fn(() => service),
    mockEnsureGraphUser: vi.fn(),
    mockBackendRpc: vi.fn(),
    service,
  }
})

vi.mock("@/lib/judge/require-mutable-user", () => ({ requireMutableUser: mockRequireMutableUser }))
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateService }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
// The graph handler (`media_discard_upload.ts`) has its own graph test; here the routed call is mocked.
vi.mock("@/lib/data/rpc", () => ({ getBackendRpc: () => mockBackendRpc }))

const USER = "11111111-1111-4111-8111-111111111111"
const ASSET_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const ASSET_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/api/storage/cleanup", { method: "POST", body: JSON.stringify(body) }))

describe("POST /api/storage/cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireMutableUser.mockResolvedValue({ ok: true, user: { id: USER } })
    service.rpc.mockResolvedValue({ data: { ok: true }, error: null })
    service.inFn.mockResolvedValue({ data: [{ id: ASSET_B }] })
    mockBackendRpc.mockImplementation(async (_name: string, args: { p_asset_id: string }) => ({
      data: { ok: true, data: { assetId: args.p_asset_id, discarded: args.p_asset_id !== ASSET_A } },
      error: null,
    }))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    mockRequireMutableUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    })
    const response = await post({ asset_ids: [ASSET_A] })
    expect(response.status).toBe(401)
    expect(service.rpc).not.toHaveBeenCalled()
  })

  it("in supabase mode discards every owned upload as before", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    const response = await post({ asset_ids: [ASSET_A], storage_paths: [`${USER}/items/b.jpg`, "someone-else/x.jpg"] })
    expect(await response.json()).toEqual({ success: true, discarded: 2 })
    expect(service.inFn).toHaveBeenCalledWith("object_path", [`${USER}/items/b.jpg`])
    expect(service.rpc).toHaveBeenCalledWith("media_discard_upload", { p_owner_id: USER, p_asset_id: ASSET_A })
    expect(service.rpc).toHaveBeenCalledWith("media_discard_upload", { p_owner_id: USER, p_asset_id: ASSET_B })
    expect(mockBackendRpc).not.toHaveBeenCalled()
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })

  it("in supabase mode rejects a request with nothing to discard", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    expect((await post({ asset_ids: [] })).status).toBe(400)
  })

  it("in neo4j mode without GRAPH_OWNS_STORAGE does nothing and says so", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    const response = await post({ asset_ids: [ASSET_A] })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, discarded: 0, skipped: "graph_does_not_own_storage" })
    expect(mockCreateService).not.toHaveBeenCalled()
    expect(service.rpc).not.toHaveBeenCalled()
  })

  it("in neo4j mode with GRAPH_OWNS_STORAGE discards through the routed graph handler and counts what it kept", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const response = await post({
      asset_ids: [ASSET_A.toUpperCase(), "not-a-uuid"],
      storage_paths: [`${USER}/items/b.jpg`],
    })
    expect(await response.json()).toEqual({ success: true, discarded: 1, referenced: 1 })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith(USER)
    expect(mockBackendRpc).toHaveBeenCalledTimes(2)
    expect(mockBackendRpc).toHaveBeenCalledWith("media_discard_upload", { p_owner_id: USER, p_asset_id: ASSET_A })
    expect(mockBackendRpc).toHaveBeenCalledWith("media_discard_upload", { p_owner_id: USER, p_asset_id: ASSET_B })
    expect(service.rpc).not.toHaveBeenCalled()
  })

  it("in neo4j mode logs a failed discard and carries on", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    mockBackendRpc.mockResolvedValueOnce({ data: null, error: { message: "graph down" } })
    const response = await post({ asset_ids: [ASSET_A, ASSET_B] })
    expect(await response.json()).toEqual({ success: true, discarded: 1, referenced: 0 })
    expect(mockBackendRpc).toHaveBeenCalledTimes(2)
    consoleError.mockRestore()
  })

  it("in neo4j mode with GRAPH_OWNS_STORAGE rejects ids that are not uuids", async () => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("GRAPH_OWNS_STORAGE", "true")
    expect((await post({ asset_ids: ["nope"] })).status).toBe(400)
    expect(service.rpc).not.toHaveBeenCalled()
  })
})
