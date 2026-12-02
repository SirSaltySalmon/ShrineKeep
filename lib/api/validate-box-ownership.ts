import { createSupabaseServerClient } from "@/lib/supabase/server"
import { getDataBackend } from "@/lib/data/backend"
import { graphOwnedBoxIds } from "@/lib/data/boxes/neo4j"
import { ensureGraphUser } from "@/lib/graph/ensure-user"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export async function getOwnedBoxIdSet(
  supabase: Supabase,
  userId: string,
  boxIds: string[]
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(boxIds.filter(Boolean)))
  if (uniqueIds.length === 0) return new Set<string>()

  if (getDataBackend() === "neo4j") {
    await ensureGraphUser(userId)
    return graphOwnedBoxIds(userId, uniqueIds)
  }

  const { data, error } = await supabase
    .from("boxes")
    .select("id")
    .in("id", uniqueIds)
    .eq("user_id", userId)

  if (error) throw error
  return new Set((data ?? []).map((row) => row.id))
}
