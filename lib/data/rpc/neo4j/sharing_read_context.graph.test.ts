import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildPublicFixture, expectSameRpc, type PublicFixture } from "./sharing_read_testing"

// The shared style is read from user_settings through the service client: point it at the local stack.
vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

// Real databases: keep the graph config's budgets even when the default config picks this file up.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

let fx: PublicFixture

beforeAll(async () => {
  fx = await buildPublicFixture()
})

afterAll(async () => {
  await fx?.cleanup()
})

const context = (ownerId: unknown, viewerId: unknown) => ({ p_owner_id: ownerId, p_viewer_id: viewerId })

describe("sharing_read_context on Neo4j matches the SQL function", () => {
  it("answers every viewer the same way, shared style included", async () => {
    const answers: Record<string, any> = {}
    for (const label of Object.keys(fx.viewers)) {
      answers[label] = await expectSameRpc(
        fx.world,
        "sharing_read_context",
        context(fx.ownerId, fx.viewers[label]),
        label
      )
    }
    expect(answers.guest.data.viewerCategory).toBe("guest")
    expect(answers.guest.data.profile.sharedStyle).not.toBeNull()
    expect(answers.guest.data.profile.nickname).toBe("Owner Name")
    expect(answers.owner.data.profile.relationship).toBe("self")
    expect(answers.friend.data.viewerCategory).toBe("friend")
    expect(answers.stranger.data.profile.relationship).toBe("outgoing_pending")
    expect(answers.blockedByOwner.error.code).toBe("not_found")
    expect(answers.blockerOfOwner.error.code).toBe("not_found")
  })

  it("reports pending requests from the other side, blank names and no shared style", async () => {
    // The owner looks at the stranger who asked them: incoming request, Collector-<id> nickname, no style.
    const data = await expectSameRpc(fx.world, "sharing_read_context", context(fx.viewers.stranger, fx.ownerId))
    expect(data.data.profile.relationship).toBe("incoming_pending")
    expect(data.data.profile.sharedStyle).toBeNull()
    expect(data.data.profile.nickname).toMatch(/^Collector-/)
    await expectSameRpc(fx.world, "sharing_read_context", context(fx.viewers.friend, fx.viewers.stranger))
    // Upper-case ids are cast like Postgres does.
    await expectSameRpc(
      fx.world,
      "sharing_read_context",
      context(fx.ownerId.toUpperCase(), fx.viewers.friend!.toUpperCase())
    )
  })

  it("hides unpublishable and unknown owners", async () => {
    for (const ownerId of [fx.disabledOwnerId, fx.sandboxOwnerId, randomUUID(), null]) {
      for (const viewer of [null, ownerId]) {
        const data = await expectSameRpc(fx.extra, "sharing_read_context", context(ownerId, viewer))
        expect(data?.error?.code, JSON.stringify([ownerId, viewer, data])).toBe("not_found")
      }
    }
    await expectSameRpc(fx.extra, "sharing_read_context", context(fx.friendsRootOwnerId, null))
  })

  it("fails the same way on arguments PostgREST cannot cast", async () => {
    await expectSameRpc(fx.world, "sharing_read_context", context("nope", null))
    await expectSameRpc(fx.world, "sharing_read_context", context(fx.ownerId, 42))
    await expectSameRpc(fx.world, "sharing_read_context", { p_owner_id: fx.ownerId })
  })
})
