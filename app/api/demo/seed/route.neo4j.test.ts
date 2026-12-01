import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GraphDomainError } from "@/lib/graph/tx"
import { POST } from "./route"

const {
  mockCreateSupabaseServerClient,
  mockEnsureGraphDemoTagIds,
  mockSetDashboardDemoPromptDismissed,
  mockGetEffectiveCap,
  mockGetSubscriptionStatus,
  mockEnsureGraphUser,
  mockPasteHandler,
} = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockEnsureGraphDemoTagIds: vi.fn(),
  mockSetDashboardDemoPromptDismissed: vi.fn(),
  mockGetEffectiveCap: vi.fn(),
  mockGetSubscriptionStatus: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
  mockPasteHandler: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))
vi.mock("@/lib/data/copy/neo4j", () => ({
  ensureGraphDemoTagIds: mockEnsureGraphDemoTagIds,
}))
vi.mock("@/lib/demo/set-demo-prompt-dismissed", () => ({
  setDashboardDemoPromptDismissed: mockSetDashboardDemoPromptDismissed,
}))
vi.mock("@/lib/subscription", () => ({
  getEffectiveCap: mockGetEffectiveCap,
  getSubscriptionStatus: mockGetSubscriptionStatus,
}))
vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))
vi.mock("@/lib/data/rpc/neo4j/paste_box_trees_atomic", () => ({
  default: mockPasteHandler,
}))

/** A signed-in client: `from` answers the sandbox check; its own `rpc` must not run in neo4j mode. */
function signedIn(user: { id: string } | null) {
  const rpc = vi.fn().mockRejectedValue(new Error("Postgres paste must not run in neo4j mode"))
  const from = vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({ data: { is_sandbox: false, sandbox_expires_at: null }, error: null }),
      }),
    }),
  })
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    rpc,
    from,
  })
  return { rpc, from }
}

describe("POST /api/demo/seed in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
    mockEnsureGraphDemoTagIds.mockResolvedValue(new Map([["Rare", "8a6e0e2c-1111-4c1d-9a1e-0f1e2d3c4b5a"]]))
    mockGetSubscriptionStatus.mockResolvedValue({ isPro: false })
    mockGetEffectiveCap.mockResolvedValue(100)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await POST(new Request("http://localhost/api/demo/seed") as any)
    expect(response.status).toBe(401)
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
    expect(mockPasteHandler).not.toHaveBeenCalled()
  })

  it("seeds tags and trees in the graph as the session user", async () => {
    const { rpc } = signedIn({ id: "user-1" })
    mockPasteHandler.mockResolvedValue({ created_box_ids: ["box-a", "box-b"], created_items: 9 })
    const response = await POST(new Request("http://localhost/api/demo/seed") as any)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, createdBoxIds: ["box-a", "box-b"] })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockEnsureGraphDemoTagIds).toHaveBeenCalledWith("user-1", expect.any(Array))
    expect(mockPasteHandler).toHaveBeenCalledWith(
      expect.objectContaining({ p_user_id: "user-1", p_target_parent_box_id: null })
    )
    const args = mockPasteHandler.mock.calls[0][0] as { p_nodes: unknown[] }
    expect(args.p_nodes.length).toBeGreaterThan(0)
    expect(rpc).not.toHaveBeenCalled()
    expect(mockSetDashboardDemoPromptDismissed).toHaveBeenCalled()
  })

  it("maps the graph's item cap error to 403 and leaves the prompt alone", async () => {
    signedIn({ id: "user-1" })
    mockPasteHandler.mockRejectedValue(new GraphDomainError("item_limit_reached:100:100"))
    const response = await POST(new Request("http://localhost/api/demo/seed") as any)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: "item_limit_reached", currentCount: 100, cap: 100 })
    expect(mockSetDashboardDemoPromptDismissed).not.toHaveBeenCalled()
  })
})
