import type { SupabaseClient } from "@supabase/supabase-js"
import type { TagColor } from "@/lib/types"
import type { TagChanges } from "./types"

/**
 * The tag queries `app/api/tags/route.ts` and `components/settings/tag-settings.tsx`
 * made before the experiment, moved here unchanged. Browser-safe: they run as
 * the signed-in user, so RLS, the unique and check constraints and the
 * revision triggers apply. Each returns supabase-js's own result so callers
 * keep their error handling.
 */

/** The user's tags, unsorted (callers sort with `sortTagsByColorThenName`). */
export function listSupabaseTags(supabase: SupabaseClient, userId: string) {
  return supabase.from("tags").select("*").eq("user_id", userId)
}

/** How many tags the user has (the route's cap check). */
export function countSupabaseTags(supabase: SupabaseClient, userId: string) {
  return supabase.from("tags").select("id", { count: "exact", head: true }).eq("user_id", userId)
}

/** Insert one tag and return the row. */
export function insertSupabaseTag(supabase: SupabaseClient, userId: string, name: string, color: TagColor) {
  return supabase.from("tags").insert({ user_id: userId, name, color }).select().single()
}

/** `PATCH /api/tags`: update one of the user's tags and return the row (`.single()` fails when it is not theirs). */
export function updateSupabaseTagRow(supabase: SupabaseClient, userId: string, tagId: string, changes: TagChanges) {
  return supabase.from("tags").update(changes).eq("id", tagId).eq("user_id", userId).select().single()
}

/** Settings page: rename / recolour without reading the row back. */
export function updateSupabaseTag(
  supabase: SupabaseClient,
  userId: string,
  tagId: string,
  changes: { name: string; color: TagColor }
) {
  return supabase.from("tags").update(changes).eq("id", tagId).eq("user_id", userId)
}

/** Settings page: delete one of the user's tags (`item_tags` rows go with it by cascade). */
export function deleteSupabaseTag(supabase: SupabaseClient, userId: string, tagId: string) {
  return supabase.from("tags").delete().eq("id", tagId).eq("user_id", userId)
}
