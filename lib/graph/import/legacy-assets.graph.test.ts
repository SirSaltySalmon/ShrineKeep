import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "../testing/world"
import { backfillLegacyAssets } from "./legacy-assets"

describe("legacy asset backfill (keyset)", () => {
  let world: ParityWorld
  let seeded: SeededCollection

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    // Two photos with owner-prefixed legacy paths and no asset: registrable.
    seeded = await seedCollection(world, world.owner.id, { rootItems: [{ name: "Good", photos: 2 }, { name: "Bad" }] })
    // Three photos whose path sits in another user's folder: the SQL refuses them every time.
    // More failures than one page (batch 2), which the SQL batch function would return forever.
    const other = world.users[1].id
    for (let index = 0; index < 3; index++) {
      await world.pg.query(
        "INSERT INTO public.photos (item_id, url, storage_path, is_thumbnail) VALUES ($1, $2, $3, false)",
        [seeded.itemIds.Bad, `https://example.invalid/${index}.jpg`, `${other}/items/${randomUUID()}.jpg`]
      )
    }
  })

  afterAll(async () => {
    await world.cleanup()
  })

  it("walks every candidate once, continues past failures and reports them by code", async () => {
    const counts = await backfillLegacyAssets({ pg: world.pg, batchSize: 2, ownerIds: [world.owner.id] })
    expect(counts.photosScanned).toBe(5)
    expect(counts.photosRegistered).toBe(2)
    expect(Object.values(counts.failures).reduce((sum, n) => sum + n, 0)).toBe(3)
    expect(Object.keys(counts.failures).every((key) => key.startsWith("photo:"))).toBe(true)
    expect(counts.avatarsScanned).toBe(0)

    const registered = await world.pg.query(
      `SELECT count(*)::int AS n FROM public.photos p JOIN public.items i ON i.id = p.item_id
       WHERE i.user_id = $1 AND p.asset_id IS NOT NULL`,
      [world.owner.id]
    )
    expect(registered.rows[0].n).toBe(2)
    const assets = await world.pg.query(
      "SELECT count(*)::int AS n FROM public.media_assets WHERE owner_id = $1 AND bucket = 'item-photos' AND state = 'ready'",
      [world.owner.id]
    )
    expect(assets.rows[0].n).toBe(2)
  })

  it("is safe to re-run: registered photos are skipped, failures are reported again", async () => {
    const counts = await backfillLegacyAssets({ pg: world.pg, batchSize: 2, ownerIds: [world.owner.id] })
    expect(counts.photosScanned).toBe(3)
    expect(counts.photosRegistered).toBe(0)
    expect(Object.values(counts.failures).reduce((sum, n) => sum + n, 0)).toBe(3)
  })

  it("touches nothing outside the given owners", async () => {
    const counts = await backfillLegacyAssets({ pg: world.pg, ownerIds: [world.users[1].id] })
    expect(counts).toEqual({
      photosScanned: 0,
      photosRegistered: 0,
      avatarsScanned: 0,
      avatarsRegistered: 0,
      failures: {},
    })
    const none = await backfillLegacyAssets({ pg: world.pg, ownerIds: [] })
    expect(none.photosScanned).toBe(0)
  })
})
