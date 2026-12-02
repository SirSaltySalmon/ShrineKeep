import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { listGraphItemUpdatedAt } from "./neo4j"
import { listSupabaseItemUpdatedAt } from "./supabase"
import type { ItemUpdatedAt, ServerSupabase } from "./types"

export { ItemNotFoundError, isUuid } from "./types"
export type { ItemPatchResult, ItemUpdatedAt, DeletedGraphPhoto } from "./types"

/**
 * The suggestion apply routes' read of the items they are about to patch:
 * the user's owned (`isWishlist` false) or wishlist items among `ids`.
 */
export async function listItemUpdatedAt(
  supabase: ServerSupabase,
  userId: string,
  ids: string[],
  isWishlist: boolean
): Promise<ItemUpdatedAt[]> {
  if (getDataBackend() !== "neo4j") return listSupabaseItemUpdatedAt(supabase, userId, ids, isWishlist)
  await ensureGraphUser(userId)
  return listGraphItemUpdatedAt(userId, ids, isWishlist)
}

/**
 * Text for a per-item failure in the suggestion apply routes. Errors that carry
 * a database-style `code` (PostgREST errors in supabase mode, which are not
 * `Error` instances, and the graph's errors and driver errors in neo4j mode)
 * get the generic text; the app's own errors ("Item not found", the item cap,
 * "Name is required") keep theirs, as before the experiment.
 */
export function itemEditFailureMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && !("code" in error)) return error.message
  return fallback
}
