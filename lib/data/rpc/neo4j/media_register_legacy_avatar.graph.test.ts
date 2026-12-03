import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { callGraphRpc } from "@/lib/data/rpc"
import { cleanupMediaWorld } from "./media_testing"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

vi.mock("@/lib/supabase/service", async () => {
  const { createLocalSupabase } = await import("@/lib/graph/testing/local-supabase")
  return { createSupabaseServiceClient: () => createLocalSupabase("service_role") }
})

let world: ParityWorld
let legacy: string, plain: string, other: string

const graphAvatar = async (userId: string) =>
  (await readRows("MATCH (u:User {id: $userId}) RETURN u.avatar_asset_id AS assetId", { userId }))[0].assetId

beforeAll(async () => {
  world = await createParityWorld({ users: 3 })
  ;[legacy, plain, other] = world.users.map((user) => user.id)
  await world.pg.query("UPDATE public.users SET avatar_url = $2 WHERE id = $1", [
    legacy,
    `https://project.supabase.co/storage/v1/object/public/avatars/${legacy}/avatar.jpg?v=2`,
  ])
  await world.pg.query("UPDATE public.users SET avatar_url = $2 WHERE id = $1", [
    other,
    `https://project.supabase.co/storage/v1/object/public/avatars/${legacy}/stolen.jpg`,
  ])
  await world.syncGraph()
})

afterAll(async () => {
  await cleanupMediaWorld(world)
})

describe("media_register_legacy_avatar on neo4j", () => {
  it("registers through Postgres and copies the asset id onto the graph user", async () => {
    expect(await graphAvatar(legacy)).toBeNull()
    const result = await callGraphRpc("media_register_legacy_avatar", { p_owner_id: legacy })
    expect(result.error).toBeNull()
    const assetId = (result.data as { data: { assetId: string } }).data.assetId
    expect(result.data).toEqual({ ok: true, data: { assetId, state: "ready" } })
    const profile = await world.pg.query(
      "SELECT avatar_asset_id::text AS id FROM public.public_profiles WHERE user_id = $1",
      [legacy]
    )
    expect(profile.rows[0].id).toBe(assetId)
    expect(await graphAvatar(legacy)).toBe(assetId)

    // Idempotent, and the avatar is now served on both backends alike.
    expect((await callGraphRpc("media_register_legacy_avatar", { p_owner_id: legacy })).data).toEqual(result.data)
    const args = { p_kind: "avatar", p_reference_id: legacy, p_viewer_id: null }
    const graph = await callGraphRpc("media_authorize_reference", args)
    expect(graph.data).toEqual((await world.service.rpc("media_authorize_reference", args)).data)
    expect((graph.data as { ok: boolean }).ok).toBe(true)
  })

  it("answers users without an owned legacy avatar as the SQL function does", async () => {
    for (const args of [{ p_owner_id: plain }, { p_owner_id: other }, { p_owner_id: null }]) {
      const graph = await callGraphRpc("media_register_legacy_avatar", args)
      const sql = await world.service.rpc("media_register_legacy_avatar", args)
      expect(graph.data, JSON.stringify(args)).toEqual(sql.data)
    }
    expect(await graphAvatar(plain)).toBeNull()
    expect(await graphAvatar(other)).toBeNull()
  })
})
