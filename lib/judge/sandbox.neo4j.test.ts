import { beforeEach, describe, expect, it, vi } from "vitest"
import { enqueueThenDeleteAuthUser } from "./sandbox"

const { mockCreateSupabaseServiceClient, mockPurgeAccountGraph } = vi.hoisted(() => ({
  mockCreateSupabaseServiceClient: vi.fn(),
  mockPurgeAccountGraph: vi.fn(),
}))

vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateSupabaseServiceClient }))
vi.mock("@/lib/data/account", () => ({ purgeAccountGraph: mockPurgeAccountGraph }))

const USER = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function service(deleteError: unknown = null) {
  const calls: string[] = []
  const upsert = vi.fn(async () => {
    calls.push("queue")
    return { error: null }
  })
  const deleteUser = vi.fn(async () => {
    calls.push("deleteUser")
    return { error: deleteError }
  })
  mockPurgeAccountGraph.mockImplementation(async () => {
    calls.push("graph")
  })
  mockCreateSupabaseServiceClient.mockReturnValue({ from: vi.fn(() => ({ upsert })), auth: { admin: { deleteUser } } })
  return { calls }
}

describe("enqueueThenDeleteAuthUser (account graph)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("queues, deletes the Auth user, then the same user's graph", async () => {
    const { calls } = service()
    await enqueueThenDeleteAuthUser(USER)
    expect(calls).toEqual(["queue", "deleteUser", "graph"])
    expect(mockPurgeAccountGraph).toHaveBeenCalledWith(USER)
  })

  it("leaves a failed graph delete to the sweep instead of failing the caller", async () => {
    service()
    mockPurgeAccountGraph.mockRejectedValueOnce(new Error("graph down"))
    await expect(enqueueThenDeleteAuthUser(USER)).resolves.toBeUndefined()
  })

  it("does not touch the graph when the Auth delete fails", async () => {
    const { calls } = service({ message: "nope" })
    await expect(enqueueThenDeleteAuthUser(USER)).rejects.toEqual({ message: "nope" })
    expect(calls).toEqual(["queue", "deleteUser"])
  })
})
