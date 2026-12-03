import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld } from "@/lib/graph/testing/world"
import { readRows } from "@/lib/graph/tx"
import { resetEnsuredGraphUsers } from "@/lib/graph/ensure-user"
import { getBackendRpc } from "@/lib/data/rpc"
import { purgeQueuedAccount, readPurgeQueuePage } from "./purge-account"

/**
 * The `public.users` delete trigger feeds `sandbox_purge_queue`, and
 * `purgeQueuedAccount` empties it, on the local stack. Only this file's own
 * users (and made-up ids) are touched: the route's loop over the whole queue
 * is never run here, because other test files share the database.
 */
async function graphFootprint(userId: string) {
  const [row] = await readRows(
    `RETURN COUNT { MATCH (u:User {id: $id}) } AS user, COUNT { MATCH (b:Box {user_id: $id}) } AS boxes`,
    { id: userId }
  )
  return row
}

describe("account purge (trigger, queue, purgeQueuedAccount)", () => {
  let world: ParityWorld
  let victim: string
  let bystander: string
  const madeUp = [randomUUID(), randomUUID()].sort()
  const original = process.env.DATA_BACKEND

  async function queued(ids: string[]): Promise<string[]> {
    const { rows } = await world.pg.query<{ user_id: string }>(
      "SELECT user_id::text FROM public.sandbox_purge_queue WHERE user_id = ANY($1::uuid[]) ORDER BY user_id",
      [ids]
    )
    return rows.map((row) => row.user_id)
  }

  beforeAll(async () => {
    process.env.DATA_BACKEND = "neo4j"
    world = await createParityWorld({ users: 2 })
    victim = world.users[0].id
    bystander = world.users[1].id
    const spec = (prefix: string) => ({ boxes: [{ name: `${prefix} shelf`, items: [{ name: `${prefix} figure` }] }] })
    await seedCollection(world, victim, spec("victim"))
    await seedCollection(world, bystander, spec("bystander"))
    await world.syncGraph()
  })

  afterAll(async () => {
    if (original === undefined) delete process.env.DATA_BACKEND
    else process.env.DATA_BACKEND = original
    const ids = [victim, bystander, ...madeUp].filter(Boolean)
    await world?.cleanup()
    // cleanup deletes the users, so the trigger queued them: remove this file's rows.
    await world?.pg.query("DELETE FROM public.sandbox_purge_queue WHERE user_id = ANY($1::uuid[])", [ids])
  })

  it("queues an account deleted straight from auth.users, and only that one", async () => {
    expect(await graphFootprint(victim)).toEqual({ user: 1, boxes: 1 })
    await world.pg.query("DELETE FROM auth.users WHERE id = $1", [victim])
    expect(await queued([victim, bystander])).toEqual([victim])
    // Deleting again (a retried delete, a second cascade) is not an error.
    await world.pg.query("DELETE FROM public.users WHERE id = $1", [victim])
    expect(await queued([victim])).toEqual([victim])
  })

  it("pages the queue with a keyset cursor through PostgREST, ties included", async () => {
    await world.pg.query(
      "INSERT INTO public.sandbox_purge_queue (user_id, enqueued_at) VALUES ($1, '2001-01-01T00:00:00.000001Z'), ($2, '2001-01-01T00:00:00.000001Z')",
      madeUp
    )
    const scope = [...madeUp, victim]
    const first = await readPurgeQueuePage(world.service, null, 1, { onlyUserIds: scope })
    expect(first.map((row) => row.user_id)).toEqual([madeUp[0]])
    const second = await readPurgeQueuePage(world.service, first[0], 1, { onlyUserIds: scope })
    expect(second.map((row) => row.user_id)).toEqual([madeUp[1]])
    const third = await readPurgeQueuePage(world.service, second[0], 5, { onlyUserIds: scope })
    expect(third.map((row) => row.user_id)).toEqual([victim])
    expect(await readPurgeQueuePage(world.service, third[0], 5, { onlyUserIds: scope })).toEqual([])
  })

  it("keeps the row when the storage purge was skipped, and a storage-less sweep then passes it by", async () => {
    const deleteStorage = vi.fn(async () => ({ itemPhotosDeleted: 0, avatarsDeleted: 0, skipped: true as const }))
    const outcome = await purgeQueuedAccount(madeUp[0], { service: world.service, deleteStorage })
    expect(outcome).toMatchObject({ storageSkipped: true, queueRowDeleted: false })
    expect(await queued([madeUp[0]])).toEqual([madeUp[0]])
    const pending = await readPurgeQueuePage(world.service, null, 10, { onlyUserIds: madeUp, graphPendingOnly: true })
    expect(pending.map((row) => row.user_id)).toEqual([madeUp[1]])
    const all = await readPurgeQueuePage(world.service, null, 10, { onlyUserIds: madeUp })
    expect(all.map((row) => row.user_id)).toEqual(madeUp)
  })

  it("purges the deleted account's graph, calls storage for that owner, removes the row, and leaves another user alone", async () => {
    const deleteStorage = vi.fn(async () => ({ itemPhotosDeleted: 2, avatarsDeleted: 0 }))
    const outcome = await purgeQueuedAccount(victim, { service: world.service, deleteStorage })
    expect(outcome).toEqual({ itemPhotosDeleted: 2, avatarsDeleted: 0, storageSkipped: false, queueRowDeleted: true })
    expect(deleteStorage).toHaveBeenCalledTimes(1)
    expect(deleteStorage).toHaveBeenCalledWith(world.service, victim)
    expect(await graphFootprint(victim)).toEqual({ user: 0, boxes: 0 })
    expect(await queued([victim])).toEqual([])
    expect(await graphFootprint(bystander)).toEqual({ user: 1, boxes: 1 })
    expect(await queued([bystander])).toEqual([])
  })

  it("a public read naming a deleted or unknown account creates no node", async () => {
    resetEnsuredGraphUsers()
    const rpc = getBackendRpc(world.service)
    const unknown = randomUUID()
    for (const ownerId of [victim, unknown]) {
      await rpc("sharing_read_context", { p_owner_id: ownerId, p_viewer_id: null })
      expect((await graphFootprint(ownerId)).user).toBe(0)
    }
  })
})
