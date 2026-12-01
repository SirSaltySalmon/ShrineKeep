import type { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import { INVALID_BOX_ID, isUuid } from "@/lib/data/boxes/types"
import { moveGraphItems } from "@/lib/data/item-move/neo4j"
import { assertItemIds } from "@/lib/data/item-move/types"
import { moveSupabaseItems } from "@/lib/data/item-move/supabase"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/**
 * Move items (unified function for single or batch).
 * Handles both single and batch operations efficiently.
 */
export async function moveItems(
  supabase: Supabase,
  userId: string,
  itemIds: string[],
  targetBoxId: string | null
): Promise<{ movedCount: number }> {
  if (itemIds.length === 0) {
    return { movedCount: 0 }
  }

  if (getDataBackend() === "neo4j") {
    // Neo4j has no uuid column type to reject a malformed id, so check before any query.
    assertItemIds(itemIds)
    if (targetBoxId !== null && !isUuid(targetBoxId)) throw new Error(INVALID_BOX_ID)
    await ensureGraphUser(userId)
    // Ownership checks and the relationship swap in one statement.
    return moveGraphItems(userId, itemIds, targetBoxId)
  }

  return moveSupabaseItems(supabase, userId, itemIds, targetBoxId)
}
