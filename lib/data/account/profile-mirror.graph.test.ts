import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { readRows } from "@/lib/graph/tx"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { mirrorGraphProfile } from "./neo4j"

async function node(userId: string): Promise<Record<string, unknown>> {
  const rows = await readRows(
    `MATCH (u:User {id: $userId})
     RETURN u.name AS name, u.avatar_url AS avatar_url, u.avatar_asset_id AS avatar_asset_id,
            u.wishlist_link_enabled AS wishlist_link_enabled, u.wishlist_share_token AS wishlist_share_token,
            u.sharing_revision AS revision, u.bio AS bio`,
    { userId }
  )
  return rows[0]
}

describe("profile mirror onto the User node", () => {
  let world: ParityWorld

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("sets the given fields, removes nulls, leaves the rest, and bumps the revision once", async () => {
    const id = world.owner.id
    const before = await node(id)
    await mirrorGraphProfile(id, {
      name: "Renamed",
      avatar_url: "https://example.invalid/a.png",
      wishlist_link_enabled: true,
      wishlist_share_token: `token-${id.slice(0, 8)}`,
    })
    const after = await node(id)
    expect(after.name).toBe("Renamed")
    expect(after.avatar_url).toBe("https://example.invalid/a.png")
    expect(after.wishlist_link_enabled).toBe(true)
    expect(after.wishlist_share_token).toBe(`token-${id.slice(0, 8)}`)
    expect(after.bio).toBe(before.bio)
    expect(after.revision).toBe((before.revision as number) + 1)

    await mirrorGraphProfile(id, { avatar_url: null, wishlist_share_token: null })
    const cleared = await node(id)
    expect(cleared.avatar_url).toBeNull()
    expect(cleared.wishlist_share_token).toBeNull()
    expect(cleared.name).toBe("Renamed")
    expect(cleared.wishlist_link_enabled).toBe(true)
  })

  it("does nothing when no field is given, and never touches another user", async () => {
    const other = world.users[1].id
    const otherBefore = await node(other)
    const before = await node(world.owner.id)
    await mirrorGraphProfile(world.owner.id, {})
    expect(await node(world.owner.id)).toEqual(before)
    await mirrorGraphProfile(world.owner.id, { name: "Only mine" })
    expect(await node(other)).toEqual(otherBefore)
  })
})
