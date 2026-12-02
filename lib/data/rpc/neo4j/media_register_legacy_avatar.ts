import { writeRows } from "@/lib/graph/tx"
import { authenticationRequired, mediaServiceClient, uuidArg } from "./media_shared"
import type { GraphRpcHandler } from "./shared"

/**
 * Neo4j port of `public.media_register_legacy_avatar(p_owner_id)` (final
 * definition: `20260908180000_backfill_media_assets.sql`).
 *
 * The avatar reference lives in Postgres in both modes: `users.avatar_url` is
 * profile data and every avatar writer (`media_attach_avatar`, avatar removal,
 * owner purge) updates `public_profiles.avatar_asset_id`. So the registration
 * runs in Postgres through the real SQL function, which also gives the new
 * asset its live Postgres reference (no GC sweep can collect it). The
 * resulting id is then copied onto the graph `User` node when the graph copy
 * has none, so the two stay in step. The SQL envelope is returned unchanged.
 */

/** `public_profiles` changes do not bump `sharing_revision` in Postgres, so this takes the lock only. */
const MIRROR_AVATAR = `
MATCH (owner:User {id: $userId})
WHERE owner.avatar_asset_id IS NULL
SET owner.lock_nonce = randomUUID(), owner.avatar_asset_id = $assetId
RETURN owner.id AS id`

const handler: GraphRpcHandler = async (args) => {
  const ownerId = uuidArg(args.p_owner_id)
  if (ownerId === null) return authenticationRequired()
  const service = await mediaServiceClient()
  const { data, error } = await service.rpc("media_register_legacy_avatar", { p_owner_id: ownerId })
  if (error) throw error
  const envelope = data as { ok?: unknown; data?: { assetId?: unknown; state?: unknown } } | null
  const assetId = envelope?.ok === true ? envelope.data?.assetId : undefined
  if (typeof assetId === "string" && envelope?.data?.state === "ready") {
    await writeRows(MIRROR_AVATAR, { userId: ownerId, assetId })
  }
  return data
}

export default handler
