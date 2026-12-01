import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { deleteGraphCreatedBox, listGraphItemMatches } from "./neo4j"
import {
  deleteSupabaseCreatedBox,
  listSupabaseImportMatches,
  listSupabaseSuggestionMatches,
} from "./supabase"
import type { ExistingItemMatchRow } from "./types"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * The reads and the rollback the item-creating routes need besides
 * `createItems`, picked by `getDataBackend()`. `createItems` itself
 * (`lib/api/create-item.ts`) dispatches on its own.
 */

/** Existing items for the wishlist import preview (name and kind). */
export async function listItemsForImportPreview(supabase: Supabase, userId: string): Promise<ExistingItemMatchRow[]> {
  if (getDataBackend() === "neo4j") {
    await ensureGraphUser(userId)
    return listGraphItemMatches(userId)
  }
  return listSupabaseImportMatches(supabase, userId)
}

/** Existing items for the staged suggestion preview (name, kind and container). */
export async function listItemsForSuggestionPreview(supabase: Supabase, userId: string): Promise<ExistingItemMatchRow[]> {
  if (getDataBackend() === "neo4j") {
    await ensureGraphUser(userId)
    return listGraphItemMatches(userId)
  }
  return listSupabaseSuggestionMatches(supabase, userId)
}

/** Best-effort removal of the box a failed staged-suggestion apply created. */
export async function rollbackCreatedBox(supabase: Supabase, userId: string, boxId: string): Promise<void> {
  if (getDataBackend() === "neo4j") {
    await ensureGraphUser(userId)
    await deleteGraphCreatedBox(userId, boxId)
    return
  }
  await deleteSupabaseCreatedBox(supabase, userId, boxId)
}
