import type { SupabaseClient } from "@supabase/supabase-js"
import type { Box } from "@/lib/types"
import type { BoxIdentity, BoxPickerLevel } from "./types"

/**
 * The direct Supabase calls the box dialogs made before the experiment, moved
 * here unchanged. Browser-safe: they run as the signed-in user, so RLS and the
 * box triggers apply. Box create and move stay in `lib/api/create-box.ts` and
 * `lib/api/move-box.ts`.
 */

/** `components/box-dialog.tsx`: rename / redescribe a box. */
export async function updateSupabaseBoxIdentity(
  supabase: SupabaseClient,
  userId: string,
  boxId: string,
  identity: BoxIdentity
): Promise<void> {
  const { error } = await supabase
    .from("boxes")
    .update({
      name: identity.name,
      description: identity.description,
    })
    .eq("id", boxId)
    .eq("user_id", userId)
  if (error) throw error
}

/** `components/box-picker-dialog.tsx`: the current box and its children (top-level boxes for null). */
export async function getSupabasePickerLevel(
  supabase: SupabaseClient,
  userId: string,
  boxId: string | null
): Promise<BoxPickerLevel> {
  let query = supabase
    .from("boxes")
    .select("*")
    .eq("user_id", userId)
    .order("position", { ascending: true })

  let currentBox: Box | null = null
  if (boxId) {
    query = query.eq("parent_box_id", boxId)
    const { data: current } = await supabase
      .from("boxes")
      .select("*")
      .eq("id", boxId)
      .eq("user_id", userId)
      .single()
    currentBox = (current as Box | null) ?? null
  } else {
    query = query.is("parent_box_id", null)
  }

  const { data, error } = await query
  if (error) throw error
  return { currentBox, childBoxes: (data ?? []) as Box[] }
}
