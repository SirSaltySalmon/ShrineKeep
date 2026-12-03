import { describe, expect, it } from "vitest"
import { createParityWorld, getLocalPg } from "./world"

describe("parity world cleanup", () => {
  it("removes the world's rows from sandbox_purge_queue, including those queued by the user delete", async () => {
    const world = await createParityWorld({ users: 2 })
    const ids = world.users.map((user) => user.id)
    // What the account-purge trigger (or the sandbox flow) leaves behind; cleanup must not leave it on the shared queue.
    await world.pg.query(
      "INSERT INTO public.sandbox_purge_queue (user_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING",
      [ids]
    )
    await world.cleanup()
    const left = await getLocalPg().query(
      "SELECT count(*)::int AS n FROM public.sandbox_purge_queue WHERE user_id = ANY($1::uuid[])",
      [ids]
    )
    expect(left.rows[0].n).toBe(0)
    const users = await getLocalPg().query("SELECT count(*)::int AS n FROM public.users WHERE id = ANY($1::uuid[])", [
      ids,
    ])
    expect(users.rows[0].n).toBe(0)
  })
})
