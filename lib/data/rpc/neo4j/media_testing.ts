import { randomUUID } from "node:crypto"
import type { ParityWorld } from "@/lib/graph/testing/world"

/** Fixture helpers for the `media_*` graph tests. Postgres is the source; call `world.syncGraph()` after. */

export async function insertAsset(
  world: ParityWorld,
  userId: string,
  bucket: "item-photos" | "avatars",
  state = "ready"
): Promise<{ id: string; path: string }> {
  const path = `${userId}/${bucket === "avatars" ? "avatar" : "items"}/${randomUUID()}.jpg`
  const result = await world.pg.query(
    "INSERT INTO public.media_assets (owner_id, bucket, object_path, mime, byte_size, state) VALUES ($1, $2, $3, 'image/jpeg', 100, $4) RETURNING id",
    [userId, bucket, path, state]
  )
  return { id: result.rows[0].id, path }
}

export async function insertPhoto(
  world: ParityWorld,
  itemId: string,
  url: string,
  storagePath: string | null,
  assetId: string | null
): Promise<string> {
  const result = await world.pg.query(
    "INSERT INTO public.photos (item_id, url, storage_path, asset_id, is_thumbnail) VALUES ($1, $2, $3, $4, false) RETURNING id",
    [itemId, url, storagePath, assetId]
  )
  return result.rows[0].id
}

export async function setAvatar(world: ParityWorld, userId: string): Promise<string> {
  const avatar = await insertAsset(world, userId, "avatars")
  await world.pg.query(
    `INSERT INTO public.public_profiles (user_id, avatar_asset_id) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET avatar_asset_id = EXCLUDED.avatar_asset_id`,
    [userId, avatar.id]
  )
  return avatar.id
}

/**
 * `world.cleanup()` deletes the users' `media_assets`, which an avatar
 * reference blocks (`public_profiles_avatar_asset_id_fkey`). Detach avatars
 * first, then clean up.
 */
export async function cleanupMediaWorld(world: ParityWorld | undefined): Promise<void> {
  if (!world) return
  await world.pg.query("UPDATE public.public_profiles SET avatar_asset_id = NULL WHERE user_id = ANY($1::uuid[])", [
    world.users.map((user) => user.id),
  ])
  await world.cleanup()
}
