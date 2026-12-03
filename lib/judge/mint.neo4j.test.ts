import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mintSandboxSession } from "./mint"

const { mockCreateSupabaseServiceClient, mockEnsureGraphUser, mockSupabaseOnResponse, mockEnqueueThenDelete } =
  vi.hoisted(() => ({
    mockCreateSupabaseServiceClient: vi.fn(),
    mockEnsureGraphUser: vi.fn(),
    mockSupabaseOnResponse: vi.fn(),
    mockEnqueueThenDelete: vi.fn(),
  }))

vi.mock("@/lib/supabase/service", () => ({ createSupabaseServiceClient: mockCreateSupabaseServiceClient }))
vi.mock("@/lib/graph/ensure-user", () => ({ ensureGraphUser: mockEnsureGraphUser }))
vi.mock("@/lib/judge/session-response", () => ({ supabaseOnResponse: mockSupabaseOnResponse }))
vi.mock("@/lib/judge/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sandbox")>()),
  enqueueThenDeleteAuthUser: mockEnqueueThenDelete,
}))

const MINTED = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"

function setup() {
  const calls: string[] = []
  const update = vi.fn((values: Record<string, unknown>) => {
    calls.push(`flag:${values.is_sandbox}`)
    return { eq: vi.fn().mockResolvedValue({ error: null }) }
  })
  mockCreateSupabaseServiceClient.mockReturnValue({
    auth: { admin: { createUser: vi.fn().mockResolvedValue({ data: { user: { id: MINTED } }, error: null }) } },
    from: vi.fn(() => ({ update })),
  })
  mockEnsureGraphUser.mockImplementation(async (id: string) => {
    calls.push(`graph:${id}`)
  })
  mockSupabaseOnResponse.mockReturnValue({
    auth: { signInWithPassword: vi.fn().mockResolvedValue({ error: null }) },
  })
  return { calls, update }
}

describe("mintSandboxSession (neo4j mode)", () => {
  const original = process.env.DATA_BACKEND

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    if (original === undefined) delete process.env.DATA_BACKEND
    else process.env.DATA_BACKEND = original
    vi.restoreAllMocks()
  })

  it("creates the User node after the sandbox flag is set", async () => {
    process.env.DATA_BACKEND = "neo4j"
    const { calls, update } = setup()
    const response = await mintSandboxSession(new Request("http://localhost/api/judge/enter") as never, "captcha")
    expect(response.status).toBe(200)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ is_sandbox: true, sandbox_expires_at: expect.any(String) })
    )
    expect(calls).toEqual(["flag:true", `graph:${MINTED}`])
  })

  it("still signs the judge in when the graph is briefly unavailable", async () => {
    process.env.DATA_BACKEND = "neo4j"
    setup()
    mockEnsureGraphUser.mockRejectedValue(new Error("graph down"))
    const response = await mintSandboxSession(new Request("http://localhost/api/judge/enter") as never, "captcha")
    expect(response.status).toBe(200)
    expect(mockEnqueueThenDelete).not.toHaveBeenCalled()
  })

  it("does not touch the graph in supabase mode", async () => {
    process.env.DATA_BACKEND = "supabase"
    setup()
    await mintSandboxSession(new Request("http://localhost/api/judge/enter") as never, "captcha")
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })
})
