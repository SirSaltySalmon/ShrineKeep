import type { createSupabaseServerClient } from "@/lib/supabase/server"
import type { ItemPatch } from "@/lib/item-patch"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { applySupabaseItemPatch } from "@/lib/data/item-edit/supabase"
import { applyGraphItemPatch, type GraphItemEditDeps } from "@/lib/data/item-edit/neo4j"
import type { ItemPatchResult } from "@/lib/data/item-edit/types"
import { removeGraphUnreferencedStorage } from "./photo-storage"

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
 * `lib/data/item-edit/neo4j.ts`) and then removes files only the deleted
 * photos used, when the graph is allowed to delete storage.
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
  if (outcome.deletedPhotos.length > 0) {
    await removeGraphUnreferencedStorage(supabase, userId, outcome.deletedPhotos)
  }
  // The id as the caller sent it, as the Supabase path returns it.
  return { itemId: patch.id, operations: outcome.operations }
}
