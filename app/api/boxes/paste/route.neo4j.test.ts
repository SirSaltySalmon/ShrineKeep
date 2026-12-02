import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GraphDomainError } from "@/lib/graph/tx"
import { POST } from "./route"

const {
  mockCreateSupabaseServerClient,
  mockExpandBoxRefsToTrees,
  mockGetSubscriptionStatus,
  mockGetEffectiveCap,
  mockGetOwnedBoxIdSet,
  mockEnsureGraphUser,
  mockPasteHandler,
} = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
  mockExpandBoxRefsToTrees: vi.fn(),
  mockGetSubscriptionStatus: vi.fn(),
  mockGetEffectiveCap: vi.fn(),
  mockGetOwnedBoxIdSet: vi.fn(),
  mockEnsureGraphUser: vi.fn(),
  mockPasteHandler: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}))

vi.mock("@/lib/api/copy-expand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/copy-expand")>()),
  expandBoxRefsToTrees: mockExpandBoxRefsToTrees,
}))

vi.mock("@/lib/subscription", () => ({
  getSubscriptionStatus: mockGetSubscriptionStatus,
  getEffectiveCap: mockGetEffectiveCap,
}))

vi.mock("@/lib/api/validate-box-ownership", () => ({
  getOwnedBoxIdSet: mockGetOwnedBoxIdSet,
}))

vi.mock("@/lib/graph/ensure-user", () => ({
  ensureGraphUser: mockEnsureGraphUser,
}))

// The graph handler the RPC router loads for this name.
vi.mock("@/lib/data/rpc/neo4j/paste_box_trees_atomic", () => ({
  default: mockPasteHandler,
}))

const PARENT = "6f1c1d1e-8a3b-4c2d-9e0f-1a2b3c4d5e6f"
const SOURCE = "0b6c1f3e-2d4a-4b5c-8d6e-7f8091a2b3c4"
const TREE = { name: "Root", description: null, children: [], items: [], wishlistItems: [] }

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/boxes/paste", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** A signed-in client whose own `rpc` must never be used in neo4j mode. */
function signedIn(user: { id: string } | null) {
  const rpc = vi.fn().mockRejectedValue(new Error("Postgres paste must not run in neo4j mode"))
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
    rpc,
  })
  return rpc
}

describe("POST /api/boxes/paste in neo4j mode", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("DATA_BACKEND", "neo4j")
    mockEnsureGraphUser.mockResolvedValue(undefined)
    mockGetSubscriptionStatus.mockResolvedValue({ isPro: false })
    mockGetEffectiveCap.mockResolvedValue(100)
    mockGetOwnedBoxIdSet.mockResolvedValue(new Set([PARENT]))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("returns 401 without a session", async () => {
    signedIn(null)
    const response = await POST(makeRequest({ trees: [TREE] }) as any)
    expect(response.status).toBe(401)
    expect(mockPasteHandler).not.toHaveBeenCalled()
    expect(mockEnsureGraphUser).not.toHaveBeenCalled()
  })

  it("returns 400 for a target parent that is not a uuid", async () => {
    signedIn({ id: "user-1" })
    const response = await POST(makeRequest({ trees: [TREE], targetParentBoxId: "box-1" }) as any)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "targetParentBoxId must reference one of your boxes" })
    expect(mockPasteHandler).not.toHaveBeenCalled()
  })

  it("returns 400 for source box ids that are not uuids", async () => {
    signedIn({ id: "user-1" })
    const response = await POST(makeRequest({ sourceRootBoxIds: [SOURCE, "nope"] }) as any)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "Invalid box id" })
    expect(mockExpandBoxRefsToTrees).not.toHaveBeenCalled()
  })

  it("pastes through the graph handler as the session user", async () => {
    const rpc = signedIn({ id: "user-1" })
    mockExpandBoxRefsToTrees.mockResolvedValue([TREE])
    mockPasteHandler.mockResolvedValue({ created_box_ids: ["box-a"], created_items: 0 })
    const response = await POST(
      makeRequest({ sourceRootBoxIds: [SOURCE], targetParentBoxId: PARENT, userId: "someone-else" }) as any
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, createdBoxIds: ["box-a"] })
    expect(mockEnsureGraphUser).toHaveBeenCalledWith("user-1")
    expect(mockExpandBoxRefsToTrees).toHaveBeenCalledWith(expect.anything(), "user-1", [SOURCE])
    expect(mockPasteHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        p_user_id: "user-1",
        p_target_parent_box_id: PARENT,
        p_nodes: [expect.objectContaining({ name: "Root", parent_temp_id: null, position: 0 })],
      })
    )
    expect(rpc).not.toHaveBeenCalled()
    // p_cap is ignored on both backends: neo4j mode skips the subscription reads.
    expect(mockGetSubscriptionStatus).not.toHaveBeenCalled()
    expect(mockGetEffectiveCap).not.toHaveBeenCalled()
  })

  it("maps the graph's item cap error to 403", async () => {
    signedIn({ id: "user-1" })
    mockPasteHandler.mockRejectedValue(new GraphDomainError("item_limit_reached:98:100"))
    const response = await POST(makeRequest({ trees: [TREE] }) as any)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: "item_limit_reached", currentCount: 98, cap: 100 })
  })

  it("reports other graph errors as the Supabase path reports rpc errors", async () => {
    signedIn({ id: "user-1" })
    mockPasteHandler.mockRejectedValue(new GraphDomainError("invalid parent_temp_id in nodes payload"))
    const response = await POST(makeRequest({ trees: [TREE] }) as any)
    expect(response.status).toBe(500)
    // supabase-js returns PostgrestError (an Error), whose message the route shows; the graph path matches it.
    await expect(response.json()).resolves.toEqual({ error: "invalid parent_temp_id in nodes payload" })
  })
})
