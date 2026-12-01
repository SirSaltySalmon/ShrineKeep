import type { SupabaseClient } from "@supabase/supabase-js"
import type { ValueHistoryRow } from "./types"

/**
 * The value graph's direct `value_history` calls, moved here unchanged from
 * `components/value-graph.tsx`. They run in the browser as the signed-in user
 * and address rows by id only: RLS ("value history for own items") is what
 * keeps them to the user's own items, so a row that is not the user's is left
 * alone without an error on update and delete.
 */

export async function listSupabaseValueHistory(
  supabase: SupabaseClient,
  itemId: string
): Promise<ValueHistoryRow[]> {
  const { data, error } = await supabase
    .from("value_history")
    .select("*")
    .eq("item_id", itemId)
    .order("recorded_at", { ascending: true })

  if (error) throw error
  return (data as ValueHistoryRow[] | null) || []
}

export async function deleteSupabaseValuePoint(supabase: SupabaseClient, recordId: string): Promise<void> {
  const { error } = await supabase
    .from("value_history")
    .delete()
    .eq("id", recordId)

  if (error) throw error
}

/** `recordedAt` is an ISO timestamp. */
export async function updateSupabaseValuePointDate(
  supabase: SupabaseClient,
  recordId: string,
  recordedAt: string
): Promise<void> {
  const { error } = await supabase
    .from("value_history")
    .update({ recorded_at: recordedAt })
    .eq("id", recordId)

  if (error) throw error
}

/** Without `recordedAt` the row takes the column default, now. */
export async function addSupabaseValuePoint(
  supabase: SupabaseClient,
  itemId: string,
  value: number,
  recordedAt?: string
): Promise<void> {
  const row: { item_id: string; value: number; recorded_at?: string } = { item_id: itemId, value }
  if (recordedAt !== undefined) row.recorded_at = recordedAt
  const { error } = await supabase.from("value_history").insert(row)
  if (error) throw error
}
