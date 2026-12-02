import type { createSupabaseServerClient } from "@/lib/supabase/server"
import type { ItemPatch } from "@/lib/item-patch"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { applySupabaseItemPatch } from "@/lib/data/item-edit/supabase"
import { applyGraphItemPatch, type GraphItemEditDeps } from "@/lib/data/item-edit/neo4j"
import type { ItemPatchResult } from "@/lib/data/item-edit/types"
import { releaseGraphPhotos, type ReleasedGraphPhoto } from "@/lib/data/media-release"

export { ItemNotFoundError } from "@/lib/data/item-edit/types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

async function defaultGraphDeps(): Promise<GraphItemEditDeps> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
  let client: ReturnType<typeof createSupabaseServiceClient> | undefined
  return {
    service: () => {
      if (!client) client = createSupabaseServiceClient()
      return client
    },
  }
}

/**
 * Apply a sparse item PATCH (scalars, photos, tags, value history) for the
 * signed-in user. Supabase mode runs the table calls it always has; neo4j
 * mode applies the whole patch in one graph statement (see
 * `lib/data/item-edit/neo4j.ts`); the assets of removed photos and the
 * assets a photo update replaced go on the GC queue after the response
 * (`lib/data/media-release`). Neo4j mode never removes a file here.
 *
 * `graphDeps` is for tests; routes leave it out.
 */
export async function applyItemPatch({
  supabase,
  userId,
  patch,
  graphDeps,
}: {
  supabase: Supabase
  userId: string
  patch: ItemPatch
  graphDeps?: GraphItemEditDeps
}): Promise<ItemPatchResult> {
  if (getDataBackend() !== "neo4j") {
    return applySupabaseItemPatch({ supabase, userId, patch })
  }

  await ensureGraphUser(userId)
  const outcome = await applyGraphItemPatch(userId, patch, graphDeps ?? (await defaultGraphDeps()))
  const released = outcome.releasedAssetIds.map((assetId) => ({ asset_id: assetId }))
  releaseGraphPhotos(userId, (outcome.deletedPhotos as ReleasedGraphPhoto[]).concat(released))
  // The id as the caller sent it, as the Supabase path returns it.
  return { itemId: patch.id, operations: outcome.operations }
}
