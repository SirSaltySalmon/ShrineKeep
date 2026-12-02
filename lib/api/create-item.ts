import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { isProUser, getEffectiveCap, getItemCount } from "@/lib/subscription"
import { ItemCapExceededError, itemCapErrorFromDb } from "@/lib/api/item-cap-error"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { getBackendRpc } from "@/lib/data/rpc"
import { createSupabaseItems } from "@/lib/data/item-create/supabase"
import {
  assertGraphPhotoAssets,
  createGraphItems,
  prepareGraphItemSpecs,
  type AssetRpc,
} from "@/lib/data/item-create/neo4j"
import type { CreateItemInput, CreateItemsResult } from "@/lib/data/item-create/types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

interface CreateItemsParams {
  supabase: Supabase
  userId: string
  items: CreateItemInput[]
}

/** `media_get_owned_asset` stays on Postgres: the asset registry is not in the graph. */
async function assetRpc(): Promise<AssetRpc> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  return getBackendRpc(createSupabaseServiceClient())
}

/**
 * neo4j mode: one statement checks the cap, the box targets and the tags and
 * creates the whole batch, so a failed check leaves nothing behind. The cap
 * itself (subscription, grandfathering) is read from Postgres, where billing lives.
 */
async function createItemsInGraph(
  supabase: Supabase,
  userId: string,
  items: CreateItemInput[],
  operations: string[]
): Promise<string[]> {
  await ensureGraphUser(userId)
  const specs = prepareGraphItemSpecs(userId, items)

  let cap: number | null = null
  if (specs.some((spec) => !spec.is_wishlist)) {
    const pro = await isProUser(supabase, userId)
    const effective = await getEffectiveCap(supabase, userId, pro)
    cap = isFinite(effective) ? effective : null
  }

  // Last step before the write, to keep the window short: Postgres checks the asset inside the
  // photo insert, but the registry is in another store here, so an asset deleted between this
  // check and the write can still end up referenced (experiment-grade gap, see the PR).
  if (specs.some((spec) => spec.photos.some((photo) => photo.asset_id !== null))) {
    await assertGraphPhotoAssets(await assetRpc(), userId, specs)
  }

  let outcome
  try {
    outcome = await createGraphItems(userId, specs, cap)
  } catch (error) {
    throw itemCapErrorFromDb(error) ?? error
  }

  // Same log lines, in the same order, as the Supabase path.
  if (outcome.validatedTags > 0) operations.push(`validated ${outcome.validatedTags} unique tag(s)`)
  operations.push(`created ${outcome.itemIds.length} item(s)`)
  if (outcome.photos > 0) operations.push(`inserted ${outcome.photos} photo(s)`)
  if (outcome.valuePoints > 0) operations.push(`inserted ${outcome.valuePoints} value_history record(s)`)
  if (outcome.tagLinks > 0) operations.push(`inserted ${outcome.tagLinks} item_tag association(s)`)
  return outcome.itemIds
}

/**
 * Create items (single or batch) with their photos, tags and value_history.
 * Returns the new item IDs and the operations performed.
 */
export async function createItems({
  supabase,
  userId,
  items,
}: CreateItemsParams): Promise<CreateItemsResult> {
  const operations: string[] = []

  if (items.length === 0) {
    return { itemIds: [], operations: ["no items to process"] }
  }

  if (getDataBackend() === "neo4j") {
    const itemIds = await createItemsInGraph(supabase, userId, items, operations)
    return { itemIds, operations }
  }

  // Enforce free-tier item cap before inserting non-wishlist items.
  // COUNT then INSERT is not atomic: the enforce_item_cap trigger has the final say,
  // and createSupabaseItems maps its rejection to the same ItemCapExceededError.
  const newCollectionCreates = items.filter((c) => c.itemData.is_wishlist === false)
  if (newCollectionCreates.length > 0) {
    const pro = await isProUser(supabase, userId)
    const cap = await getEffectiveCap(supabase, userId, pro)
    if (isFinite(cap)) {
      const currentCount = await getItemCount(supabase, userId)
      if (currentCount + newCollectionCreates.length > cap) {
        throw new ItemCapExceededError(currentCount, cap)
      }
    }
  }

  const itemIds = await createSupabaseItems(supabase, userId, items, operations)

  return { itemIds, operations }
}
