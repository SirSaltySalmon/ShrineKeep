import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { randomUUID } from "node:crypto"
import { createParityWorld, type ParityWorld } from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { syncAccountFlags } from "@/scripts/graph/sync-account-flags"

/** `scripts/graph/sync-account-flags.ts` against the local stack, on this file's own users. */
async function node(userId: string) {
  const [row] = await readRows(
    `MATCH (u:User {id: $id})
     RETURN u.is_sandbox AS is_sandbox,
            toString(u.sandbox_expires_at) AS sandbox_expires_at,
            toString(u.public_access_disabled_at) AS public_access_disabled_at,
            u.grandfathered_item_count AS grandfathered_item_count,
            u.sharing_revision AS sharing_revision`,
    { id: userId }
  )
  return row
}

describe("syncAccountFlags", () => {
  let world: ParityWorld
  let edited: string
  let untouched: string

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    edited = world.users[0].id
    untouched = world.users[1].id
  })

  afterAll(async () => {
    await world?.cleanup()
    await world?.pg.query("DELETE FROM public.sandbox_purge_queue WHERE user_id = ANY($1::uuid[])", [
      [edited, untouched],
    ])
  })

  it("leaves matching nodes alone and does not bump their revision", async () => {
    const before = await node(edited)
    const result = await syncAccountFlags(world.pg, [edited, untouched])
    expect(result).toEqual({ updated: [], unchanged: [edited, untouched], missingInPostgres: [], missingInGraph: [] })
    expect(await node(edited)).toEqual(before)
  })

  it("copies a manual SQL edit to the node and bumps the revision once", async () => {
    // `protect_sandbox_columns` keeps the sandbox columns unless the writer is service_role, as an
    // operator's edit would be.
    const { error } = await world.service
      .from("users")
      .update({
        is_sandbox: true,
        sandbox_expires_at: "2027-01-02T03:04:05.123456Z",
        public_access_disabled_at: "2026-12-01T00:00:00.000001Z",
        grandfathered_item_count: 42,
      })
      .eq("id", edited)
    expect(error).toBeNull()
    const before = await node(edited)
    const untouchedBefore = await node(untouched)
    const result = await syncAccountFlags(world.pg, [edited.toUpperCase(), untouched])
    expect(result.updated).toEqual([edited])
    expect(result.unchanged).toEqual([untouched])
    const after = await node(edited)
    expect(after).toMatchObject({
      is_sandbox: true,
      sandbox_expires_at: "2027-01-02T03:04:05.123456Z",
      public_access_disabled_at: "2026-12-01T00:00:00.000001Z",
      grandfathered_item_count: 42,
    })
    expect(after.sharing_revision).toBe((before.sharing_revision as number) + 1)
    expect(await node(untouched)).toEqual(untouchedBefore)

    // A second run finds nothing to change (microseconds survive the round trip).
    expect((await syncAccountFlags(world.pg, [edited])).unchanged).toEqual([edited])

    // Clearing in SQL clears on the node.
    await world.pg.query(
      "UPDATE public.users SET public_access_disabled_at = NULL, grandfathered_item_count = NULL WHERE id = $1",
      [edited]
    )
    expect((await syncAccountFlags(world.pg, [edited])).updated).toEqual([edited])
    expect(await node(edited)).toMatchObject({ public_access_disabled_at: null, grandfathered_item_count: null })
  })

  it("reports unknown ids and never creates a node", async () => {
    const stranger = randomUUID()
    const result = await syncAccountFlags(world.pg, [stranger])
    expect(result.missingInPostgres).toEqual([stranger])
    expect(await node(stranger)).toBeUndefined()
  })

  it("rejects something that is not a user id", async () => {
    await expect(syncAccountFlags(world.pg, ["not-a-uuid"])).rejects.toThrow("Not a user id")
  })
})
