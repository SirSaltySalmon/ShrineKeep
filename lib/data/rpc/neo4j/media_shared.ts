import type { SupabaseClient } from "@supabase/supabase-js"
import { fail } from "./shared"

/**
 * Shared pieces of the `media_*` graph handlers.
 *
 * The image files and the asset registry (`media_assets`, `media_gc_queue`,
 * leases) stay in Supabase in both modes; what lives in the graph is the
 * `Photo` node and the `User` node. Handlers read the asset row with the
 * service client and the reference (who owns it, who may see it) from Neo4j.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What PostgREST reports when an argument does not cast to its SQL type (before the function body runs). */
export class InvalidInputSyntaxError extends Error {
  readonly code = "22P02"
  constructor(type: string, value: unknown) {
    super(`invalid input syntax for type ${type}: "${String(value)}"`)
    this.name = "InvalidInputSyntaxError"
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value)
}

/** A `uuid` argument: `null` stays `null`, anything else must cast (lower-cased, as Postgres prints it). */
export function uuidArg(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (!isUuid(value)) throw new InvalidInputSyntaxError("uuid", value)
  return value.toLowerCase()
}

/** An `integer` argument, as PostgREST casts it. */
export function integerArg(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const number = typeof value === "string" && /^[+-]?\d+$/.test(value.trim()) ? Number(value) : value
  if (typeof number !== "number" || !Number.isInteger(number)) throw new InvalidInputSyntaxError("integer", value)
  return number
}

export const notFound = () => fail("not_found", 404)
export const invalidInput = () => fail("invalid_input", 400)
export const authenticationRequired = () => fail("authentication_required", 401)

/**
 * The service-role client for the asset registry. Imported lazily so tests and
 * scripts that never reach Postgres do not need Supabase credentials.
 */
export async function mediaServiceClient(): Promise<SupabaseClient> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  return createSupabaseServiceClient()
}

export interface MediaAssetRow {
  id: string
  owner_id: string
  bucket: string
  object_path: string
  mime: string
  state: string
}

/** One `media_assets` row by id, or `null`. Throws when Postgres cannot answer. */
export async function readMediaAsset(service: SupabaseClient, assetId: string): Promise<MediaAssetRow | null> {
  const { data, error } = await service
    .from("media_assets")
    .select("id, owner_id, bucket, object_path, mime, state")
    .eq("id", assetId)
    .maybeSingle()
  if (error) throw error
  return (data as MediaAssetRow | null) ?? null
}

/** The `ok` envelope the SQL returns for a signable uploaded asset. */
export function uploadedEnvelope(referenceId: string, asset: MediaAssetRow) {
  return {
    ok: true as const,
    data: {
      kind: "uploaded",
      referenceId,
      bucket: asset.bucket,
      objectPath: asset.object_path,
      mime: asset.mime,
      externalUrl: null,
    },
  }
}

const LEGACY_MARKERS = [
  "/storage/v1/object/public/item-photos/",
  "/storage/v1/object/authenticated/item-photos/",
  "/storage/v1/object/public/avatars/",
  "/storage/v1/object/authenticated/avatars/",
]

/** `btrim(text)`: strips spaces only. */
function btrim(value: string): string {
  return value.replace(/^ +| +$/g, "")
}

/**
 * `sharing_private.parse_legacy_storage_path` (final definition:
 * `20260908180000_backfill_media_assets.sql`): the owner's object path a legacy
 * photo or avatar points at, or `null` when it names no owned upload.
 */
export function parseLegacyStoragePath(ownerId: string, storagePath: unknown, url: unknown): string | null {
  const prefix = `${ownerId.toLowerCase()}/`
  const stored = typeof storagePath === "string" ? btrim(storagePath) : ""
  if (stored !== "" && stored.startsWith(prefix) && stored.indexOf("..") < 0) return stored
  if (typeof url !== "string") return null
  for (const marker of LEGACY_MARKERS) {
    const at = url.indexOf(marker)
    if (at < 0) continue
    const path = url.slice(at + marker.length).split("?")[0]
    if (path.startsWith(prefix) && path.indexOf("..") < 0 && path.indexOf("//") < 0) return path
  }
  return null
}

/** The SQL's `photo.url ~* '^https://' AND photo.url !~* 'javascript:'`. */
export function isSafeExternalUrl(url: unknown): url is string {
  return typeof url === "string" && /^https:\/\//i.test(url) && !/javascript:/i.test(url)
}

export interface GraphPhotoRef {
  id: string
  url: unknown
  storage_path: unknown
  asset_id: unknown
}

/**
 * The tail both authorize functions share once the viewer may see the photo:
 * a registered asset must be `ready` and belong to `ownerId` (the photo's
 * owner); an unregistered upload of the owner is
 * not signed (not_found); anything else is served only as a safe external URL.
 */
export async function photoEnvelope(photo: GraphPhotoRef, ownerId: string): Promise<unknown> {
  if (typeof photo.asset_id === "string" && photo.asset_id !== "") {
    const asset = isUuid(photo.asset_id)
      ? await readMediaAsset(await mediaServiceClient(), photo.asset_id.toLowerCase())
      : null
    // Another owner's asset is not found: a graph photo may carry any id (a paste, a stale import),
    // and signing it would serve that owner's file to whoever may see this photo.
    if (!asset || asset.state !== "ready" || asset.owner_id.toLowerCase() !== ownerId.toLowerCase()) return notFound()
    return uploadedEnvelope(photo.id, asset)
  }
  if (parseLegacyStoragePath(ownerId, photo.storage_path, photo.url) !== null) return notFound()
  if (isSafeExternalUrl(photo.url)) {
    return {
      ok: true,
      data: {
        kind: "external",
        referenceId: photo.id,
        bucket: null,
        objectPath: null,
        mime: null,
        externalUrl: photo.url,
      },
    }
  }
  return notFound()
}

/**
 * The avatar asset of `userId`: `public_profiles.avatar_asset_id` joined to
 * `media_assets`, or `null`.
 *
 * Read from Postgres, not from the graph `User` node: every writer of the
 * avatar reference (upload completion through `media_attach_avatar`, avatar
 * removal in `app/api/users/me/avatar`, legacy registration, owner purge)
 * writes `public_profiles` in both modes, so the graph copy is only as fresh
 * as the last import. Serving it would keep a removed avatar visible.
 */
export async function readAvatarAsset(service: SupabaseClient, userId: string): Promise<MediaAssetRow | null> {
  const { data, error } = await service
    .from("public_profiles")
    .select("avatar_asset_id")
    .eq("user_id", userId)
    .maybeSingle()
  if (error) throw error
  const assetId = (data as { avatar_asset_id?: string | null } | null)?.avatar_asset_id
  return assetId ? readMediaAsset(service, assetId) : null
}
