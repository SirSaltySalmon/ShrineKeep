import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextResponse } from "next/server"
import { POST } from "./route"

const {
  mockRequireModerator,
  mockCreateSupabaseServiceClient,
  mockCancel,
  mockSendBanEmail,
  mockPurgeAccountGraph,
  mockRunMediaGc,
} = vi.hoisted(() => ({
  mockRequireModerator: vi.fn(),
  mockCreateSupabaseServiceClient: vi.fn(),
  mockCancel: vi.fn(),
  mockSendBanEmail: vi.fn(),
  mockPurgeAccountGraph: vi.fn(),
  mockRunMediaGc: vi.fn(),
}))

vi.mock("@/lib/moderation/moderator-session", () => ({ requireModerator: mockRequireModerator }))
vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateSupabaseServiceClient }))
vi.mock("@/lib/moderation/cancel-user-subscription", () => ({ cancelUserProSubscription: mockCancel }))
vi.mock("@/lib/moderation/send-ban-email", () => ({ sendBanEmail: mockSendBanEmail }))
vi.mock("@/lib/monitoring/sentry", () => ({ captureRouteException: vi.fn() }))
vi.mock("@/lib/data/account", () => ({ purgeAccountGraph: mockPurgeAccountGraph }))
vi.mock("@/lib/media/server/gc-worker", () => ({ runMediaGc: mockRunMediaGc }))
vi.mock("@/lib/media/server/gc-deps", () => ({ createMediaGcDependencies: vi.fn(() => ({})) }))
// The graph carries the cutover marker (the second half of "the graph owns storage").
vi.mock("@/lib/graph/cutover-marker", () => ({ hasCutoverMarker: async () => true }))

const TARGET = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function request(body: unknown) {
  return new Request("http://localhost/api/moderation/ban-user", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never
}

function service() {
  const calls: string[] = []
  const deleteUser = vi.fn(async (id: string) => {
    calls.push(`deleteUser:${id}`)
    return { error: null }
  })
  const rpc = vi.fn(async (name: string) => {
    calls.push(`rpc:${name}`)
    return { data: { ok: true, data: {} }, error: null }
  })
  const queueDelete = vi.fn(async (_column: string, id: string) => {
    calls.push(`queue:${id}`)
    return { error: null }
  })
  const client = {
    from: vi.fn(() => ({ delete: vi.fn(() => ({ eq: queueDelete })) })),
    auth: {
      admin: {
        getUserById: vi.fn().mockResolvedValue({ data: { user: { id: TARGET, email: "x@example.com" } }, error: null }),
        deleteUser,
      },
    },
    rpc,
  }
  mockPurgeAccountGraph.mockImplementation(async (id: string) => {
    calls.push(`graph:${id}`)
  })
  mockCreateSupabaseServiceClient.mockReturnValue(client)
  return { client, calls, deleteUser, rpc }
}

describe("POST /api/moderation/ban-user (neo4j mode)", () => {
  const env = { backend: process.env.DATA_BACKEND, owns: process.env.GRAPH_OWNS_STORAGE }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.DATA_BACKEND = "neo4j"
    delete process.env.GRAPH_OWNS_STORAGE
    mockRequireModerator.mockResolvedValue({ ok: true, email: "mod@example.com", user: { id: "moderator" } })
    mockCancel.mockResolvedValue({ includeSubscriptionCancelledNotice: false, subscriptionCancelled: false })
    mockSendBanEmail.mockResolvedValue(undefined)
    mockRunMediaGc.mockResolvedValue({ claimed: 0, deleted: 0 })
  })
  afterEach(() => {
    restoreEnv("DATA_BACKEND", env.backend)
    restoreEnv("GRAPH_OWNS_STORAGE", env.owns)
    vi.restoreAllMocks()
  })

  it("returns the moderator check's response without a session", async () => {
    mockRequireModerator.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) })
    const response = await POST(request({ user_id: TARGET }))
    expect(response.status).toBe(401)
    expect(mockPurgeAccountGraph).not.toHaveBeenCalled()
  })

  it("400s a malformed id before touching anything", async () => {
    const { deleteUser } = service()
    const response = await POST(request({ user_id: "not-a-uuid" }))
    expect(response.status).toBe(400)
    expect(mockPurgeAccountGraph).not.toHaveBeenCalled()
    expect(deleteUser).not.toHaveBeenCalled()
  })

  it("deletes the verified user's graph before the Auth user, and skips the storage purge", async () => {
    const { calls, rpc } = service()
    const response = await POST(request({ user_id: TARGET.toUpperCase() }))
    expect(response.status).toBe(200)
    // The graph id is the one Auth returned, not the request field.
    expect(mockPurgeAccountGraph).toHaveBeenCalledWith(TARGET)
    expect(calls[0]).toBe(`graph:${TARGET}`)
    expect(calls[1]).toBe(`deleteUser:${TARGET.toUpperCase()}`)
    expect(rpc).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({ ok: true, storage_purge_skipped: true })
  })

  it("tells the moderator the graph is gone when the Auth delete then fails", async () => {
    const { deleteUser } = service()
    deleteUser.mockResolvedValueOnce({ error: { message: "auth down" } } as never)
    const response = await POST(request({ user_id: TARGET }))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({
      error: "auth down",
      partial: { graph_deleted: true, retry_required: true },
    })
  })

  it("keeps the Auth user when the graph delete fails, so the ban can be retried", async () => {
    const { deleteUser } = service()
    mockPurgeAccountGraph.mockRejectedValueOnce(new Error("graph down"))
    const response = await POST(request({ user_id: TARGET }))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({ error: "graph down" })
    expect(deleteUser).not.toHaveBeenCalled()
  })

  it("purges storage in neo4j mode once the graph owns storage: graph, then storage, then Auth", async () => {
    process.env.GRAPH_OWNS_STORAGE = "true"
    const { rpc, calls } = service()
    const response = await POST(request({ user_id: TARGET }))
    expect(response.status).toBe(200)
    expect(rpc).toHaveBeenCalledWith("media_queue_owner_purge", { p_owner_id: TARGET })
    expect(calls.slice(0, 3)).toEqual([
      `graph:${TARGET}`,
      "rpc:media_queue_owner_purge",
      `deleteUser:${TARGET}`,
    ])
    // The ban leaves the queue to the Auth delete's trigger.
    expect(calls).not.toContain(`queue:${TARGET}`)
  })

  it("keeps the Auth user when the storage purge fails after the graph delete, and says the graph is gone", async () => {
    process.env.GRAPH_OWNS_STORAGE = "true"
    const { deleteUser, rpc } = service()
    rpc.mockResolvedValueOnce({ data: null, error: { message: "storage down" } } as never)
    const response = await POST(request({ user_id: TARGET }))
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({
      error: "media_queue_owner_purge: storage down",
      partial: { graph_deleted: true },
    })
    expect(mockPurgeAccountGraph).toHaveBeenCalledWith(TARGET)
    expect(deleteUser).not.toHaveBeenCalled()
  })
})
