import { moveBoxes } from "@/lib/api/move-box"
import { getDataBackend } from "@/lib/data/backend"
import { INVALID_BOX_ID, isUuid } from "@/lib/data/boxes/types"
import type { createSupabaseServerClient } from "@/lib/supabase/server"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export interface MoveBoxesRequestBody {
  boxId?: string
  boxIds?: string[]
  targetParentBoxId?: string | null
}

export function parseMoveBoxesRequest(body: MoveBoxesRequestBody): {
  boxIds: string[]
  targetParentBoxId: string | null
} {
  const targetParentBoxId = body.targetParentBoxId ?? null
  const boxIds = body.boxIds ?? (body.boxId ? [body.boxId] : null)

  if (!boxIds || boxIds.length === 0) {
    throw new Error("boxId or boxIds array is required")
  }

  return { boxIds, targetParentBoxId }
}

export async function moveBoxesForUser(
  supabase: Supabase,
  userId: string,
  body: MoveBoxesRequestBody
) {
  const { boxIds, targetParentBoxId } = parseMoveBoxesRequest(body)
  // Neo4j has no uuid column type to reject a malformed id, so check it up front.
  if (
    getDataBackend() === "neo4j" &&
    (!boxIds.every((id) => isUuid(id)) || (targetParentBoxId && !isUuid(targetParentBoxId)))
  ) {
    throw new Error(INVALID_BOX_ID)
  }
  return moveBoxes(supabase, userId, boxIds, targetParentBoxId)
}
