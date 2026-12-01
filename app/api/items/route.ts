import { createSupabaseServerClient } from "@/lib/supabase/server"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { createItems } from "@/lib/api/create-item"
import { applyItemPatch, ItemNotFoundError } from "@/lib/api/patch-item"
import { itemCapResponse } from "@/lib/api/item-cap-error"
import { itemCreateTypeError, itemScalarTypeError, readJsonObject } from "@/lib/api/validation"
import { getOwnedBoxIdSet } from "@/lib/api/validate-box-ownership"
import { captureRouteException } from "@/lib/monitoring/sentry"
import type { ItemPatch, ItemPhotoOps } from "@/lib/item-patch"
import { isPrivacyConflictError, PRIVACY_CONFLICT_CODE, PRIVACY_CONFLICT_MESSAGE } from "@/lib/api/privacy-conflict"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { INVALID_TAG_ID, isUuid } from "@/lib/data/item-create/types"

interface PhotoData {
  url: string
  storage_path?: string
  asset_id?: string | null
  is_thumbnail: boolean
}

interface ItemCreateRequest {
  id?: string
  name: string
  description?: string | null
  current_value?: number | null
  acquisition_date?: string | null
  acquisition_price?: number | null
  expected_price?: number | null
  thumbnail_url?: string | null
  box_id?: string | null
  wishlist_target_box_id?: string | null
  is_wishlist: boolean
  photos: PhotoData[]
  tag_ids?: string[]
  value_history?: { value: number; recorded_at: string }[]
}

const INVALID_BODY = "Request body must be a JSON object"

export async function POST(request: NextRequest) {
  let userId: string | null = null
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session
    userId = user.id
    const graph = getDataBackend() === "neo4j"
    if (graph) await ensureGraphUser(user.id)

    const raw = await readJsonObject(request)
    if (!raw) return NextResponse.json({ error: INVALID_BODY }, { status: 400 })

    if (raw.id) {
      return NextResponse.json(
        { error: "Use PATCH to update an existing item" },
        { status: 400 }
      )
    }

    const typeError = itemCreateTypeError(raw)
    if (typeError) return NextResponse.json({ error: typeError }, { status: 400 })
    const body = raw as unknown as ItemCreateRequest

    if (!body.name || !body.name.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 })
    }

    const thumbnailUrl = body.photos?.find((p) => p.is_thumbnail)?.url ?? body.thumbnail_url ?? null
    const collectionBoxId = body.is_wishlist ? null : (body.box_id || null)
    const wishlistTargetBoxId = body.is_wishlist ? (body.wishlist_target_box_id || null) : null

    const boxIdsToValidate = [
      ...(collectionBoxId ? [collectionBoxId] : []),
      ...(wishlistTargetBoxId ? [wishlistTargetBoxId] : []),
    ]
    const ownedBoxIds = await getOwnedBoxIdSet(supabase, user.id, boxIdsToValidate)
    if (collectionBoxId && !ownedBoxIds.has(collectionBoxId)) {
      return NextResponse.json({ error: "box_id must reference one of your boxes" }, { status: 400 })
    }
    if (wishlistTargetBoxId && !ownedBoxIds.has(wishlistTargetBoxId)) {
      return NextResponse.json(
        { error: "wishlist_target_box_id must reference one of your boxes" },
        { status: 400 }
      )
    }

    let acquisitionDate: string | null = null
    if (!body.is_wishlist) {
      acquisitionDate = body.acquisition_date ?? null
      if (acquisitionDate === null) acquisitionDate = new Date().toISOString().split("T")[0]
    }

    const itemData: Record<string, unknown> = {
      name: body.name.trim(),
      description: body.description?.trim() || null,
      current_value: body.current_value ?? null,
      acquisition_date: acquisitionDate,
      acquisition_price: body.is_wishlist ? null : (body.acquisition_price ?? null),
      expected_price: body.is_wishlist ? (body.expected_price ?? null) : null,
      thumbnail_url: thumbnailUrl,
      box_id: collectionBoxId,
      wishlist_target_box_id: wishlistTargetBoxId,
      user_id: user.id,
      is_wishlist: body.is_wishlist,
    }

    const tagIds = Array.isArray(body.tag_ids) ? body.tag_ids : []
    // neo4j mode validates ids before they reach Cypher; Postgres would fail the tag lookup with a 500.
    if (graph && !tagIds.every(isUuid)) {
      return NextResponse.json({ error: INVALID_TAG_ID }, { status: 400 })
    }

    const result = await createItems({
      supabase,
      userId: user.id,
      items: [
        {
          itemData,
          photos: body.photos,
          tagIds,
          valueHistory: body.value_history,
          currentValue: body.current_value,
        },
      ],
    })

    return NextResponse.json({ success: true, itemId: result.itemIds[0] })
  } catch (error: unknown) {
    const capResponse = itemCapResponse(error)
    if (capResponse) return capResponse

    // The cause can carry Postgres or RLS text: log it, answer with a fixed message.
    console.error("Error saving item:", error)
    captureRouteException(error, {
      area: "items",
      route: "/api/items",
      userId,
      tags: {
        operation: "save_item",
      },
    })
    return NextResponse.json({ error: "Could not save the item. Try again." }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  let userId: string | null = null
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session
    userId = user.id

    const raw = await readJsonObject(request)
    if (!raw) return NextResponse.json({ error: INVALID_BODY }, { status: 400 })
    if (!raw.id || typeof raw.id !== "string") {
      return NextResponse.json({ error: "id is required" }, { status: 400 })
    }

    const typeError = itemScalarTypeError(raw)
    if (typeError) return NextResponse.json({ error: typeError }, { status: 400 })
    const body = raw as unknown as ItemPatch

    if (body.name !== undefined && !body.name.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 })
    }

    const boxIdsToValidate = [
      ...(body.box_id ? [body.box_id] : []),
      ...(body.wishlist_target_box_id ? [body.wishlist_target_box_id] : []),
    ]
    const ownedBoxIds = await getOwnedBoxIdSet(supabase, user.id, boxIdsToValidate)
    if (body.box_id && !ownedBoxIds.has(body.box_id)) {
      return NextResponse.json({ error: "box_id must reference one of your boxes" }, { status: 400 })
    }
    if (body.wishlist_target_box_id && !ownedBoxIds.has(body.wishlist_target_box_id)) {
      return NextResponse.json(
        { error: "wishlist_target_box_id must reference one of your boxes" },
        { status: 400 }
      )
    }

    if (body.photos) {
      const photos = body.photos as ItemPhotoOps
      const invalid =
        (photos.create && !Array.isArray(photos.create)) ||
        (photos.update && !Array.isArray(photos.update)) ||
        (photos.delete && !Array.isArray(photos.delete))
      if (invalid) {
        return NextResponse.json({ error: "Invalid photos patch" }, { status: 400 })
      }
    }

    if (body.tag_ids !== undefined && !Array.isArray(body.tag_ids)) {
      return NextResponse.json({ error: "tag_ids must be an array" }, { status: 400 })
    }

    const result = await applyItemPatch({
      supabase,
      userId: user.id,
      patch: body,
    })

    return NextResponse.json({ success: true, itemId: result.itemId })
  } catch (error: unknown) {
    if (error instanceof ItemNotFoundError) {
      return NextResponse.json({ error: "Item not found" }, { status: 404 })
    }

    const capResponse = itemCapResponse(error)
    if (capResponse) return capResponse

    if (isPrivacyConflictError(error)) {
      return NextResponse.json(
        {
          error: PRIVACY_CONFLICT_MESSAGE,
          code: PRIVACY_CONFLICT_CODE,
        },
        { status: 409 }
      )
    }

    console.error("Error updating item:", error)
    captureRouteException(error, {
      area: "items",
      route: "/api/items",
      userId,
      tags: {
        operation: "patch_item",
      },
    })
    return NextResponse.json({ error: "Could not update the item. Try again." }, { status: 500 })
  }
}
