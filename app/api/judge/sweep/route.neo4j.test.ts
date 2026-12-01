import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "./route"

const { mockCreateSupabaseServiceClient, mockDeleteUserStorage, mockPurgeAccountGraph } = vi.hoisted(() => ({
  mockCreateSupabaseServiceClient: vi.fn(),
  mockDeleteUserStorage: vi.fn(),
  mockPurgeAccountGraph: vi.fn(),
}))

vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateSupabaseServiceClient }))
vi.mock("@/lib/moderation/delete-user-storage", () => ({ deleteUserStorage: mockDeleteUserStorage }))
vi.mock("@/lib/data/account", () => ({ purgeAccountGraph: mockPurgeAccountGraph }))

const QUEUED = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function queue(rows: (string | null)[]) {
  const maybeSingle = vi.fn()
  for (const row of rows) maybeSingle.mockResolvedValueOnce({ data: row ? { user_id: row } : null, error: null })
  const eq = vi.fn().mockResolvedValue({ error: null })
  mockCreateSupabaseServiceClient.mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        order: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ maybeSingle }) }),
      }),
      delete: vi.fn().mockReturnValue({ eq }),
    }),
  })
  return { eq }
}

function sweep() {
  return GET(new Request("http://localhost/api/judge/sweep", { headers: { authorization: "Bearer secret" } }) as never)
}

describe("GET /api/judge/sweep (account graph)", () => {
  const original = process.env.CRON_SECRET

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.CRON_SECRET = "secret"
    mockDeleteUserStorage.mockResolvedValue({ itemPhotosDeleted: 0, avatarsDeleted: 0 })
  })
  afterEach(() => {
    if (original === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = original
    vi.restoreAllMocks()
  })

  it("deletes the queued user's graph, then the queue row", async () => {
    const { eq } = queue([QUEUED, null])
    mockPurgeAccountGraph.mockResolvedValue(undefined)
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 1, failed: 0 })
    expect(mockPurgeAccountGraph).toHaveBeenCalledWith(QUEUED)
    expect(eq).toHaveBeenCalledWith("user_id", QUEUED)
  })

  it("keeps the queue row when the graph delete fails, so the next run retries", async () => {
    const { eq } = queue([QUEUED])
    mockPurgeAccountGraph.mockRejectedValue(new Error("graph down"))
    const response = await sweep()
    await expect(response.json()).resolves.toEqual({ ok: true, purged: 0, failed: 1 })
    expect(eq).not.toHaveBeenCalled()
  })

  it("never reaches the graph without the cron secret", async () => {
    const response = await GET(new Request("http://localhost/api/judge/sweep") as never)
    expect(response.status).toBe(401)
    expect(mockPurgeAccountGraph).not.toHaveBeenCalled()
  })
})
