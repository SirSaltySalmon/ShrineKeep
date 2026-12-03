import { beforeEach, describe, expect, it, vi } from "vitest"
import { photoEnvelope } from "./media_shared"

const { asset } = vi.hoisted(() => ({ asset: { row: null as Record<string, unknown> | null } }))

vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: asset.row, error: null }) }) }),
    }),
  }),
}))

const OWNER = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"
const ASSET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const PHOTO = {
  id: "photo-1",
  url: "https://example.invalid/x.jpg",
  storage_path: `${OWNER}/items/x.jpg`,
  asset_id: ASSET,
}

const row = (overrides: Record<string, unknown> = {}) => ({
  id: ASSET,
  owner_id: OWNER,
  bucket: "item-photos",
  object_path: `${OWNER}/items/x.jpg`,
  mime: "image/jpeg",
  state: "ready",
  ...overrides,
})

describe("photoEnvelope", () => {
  beforeEach(() => {
    asset.row = null
  })

  it("signs the photo owner's ready asset", async () => {
    asset.row = row()
    await expect(photoEnvelope(PHOTO, OWNER)).resolves.toMatchObject({
      ok: true,
      data: { kind: "uploaded", referenceId: "photo-1", objectPath: `${OWNER}/items/x.jpg` },
    })
  })

  it("answers not found for another owner's asset", async () => {
    asset.row = row({ owner_id: OTHER, object_path: `${OTHER}/items/x.jpg` })
    await expect(photoEnvelope(PHOTO, OWNER)).resolves.toEqual({ ok: false, error: { code: "not_found", status: 404 } })
  })

  it("answers not found for an asset that is not ready", async () => {
    asset.row = row({ state: "deleting" })
    await expect(photoEnvelope(PHOTO, OWNER)).resolves.toEqual({ ok: false, error: { code: "not_found", status: 404 } })
  })
})
