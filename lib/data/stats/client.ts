import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import {
  addSupabaseValuePoint,
  deleteSupabaseValuePoint,
  listSupabaseValueHistory,
  updateSupabaseValuePointDate,
} from "./supabase"
import type { ValueHistoryRow } from "./types"

/**
 * Browser entry points for the item dialog's value graph. Supabase mode keeps
 * the direct `value_history` calls (RLS keeps them to the user's own items);
 * neo4j mode goes through `app/api/data/stats/value-history/**`, which takes
 * the user from the session and checks the item is theirs.
 */

const VALUE_HISTORY_PATH = "/api/data/stats/value-history"

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null
  return typeof body?.error === "string" ? body.error : fallback
}

async function send(url: string, init: RequestInit, fallback: string): Promise<Response> {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(await errorMessage(response, fallback))
  return response
}

/** One item's value history, oldest first. */
export async function listValueHistory(supabase: SupabaseClient, itemId: string): Promise<ValueHistoryRow[]> {
  if (getClientDataBackend() === "neo4j") {
    const response = await send(
      `${VALUE_HISTORY_PATH}?itemId=${encodeURIComponent(itemId)}`,
      { method: "GET" },
      "Failed to load value history"
    )
    return (await response.json()) as ValueHistoryRow[]
  }
  return listSupabaseValueHistory(supabase, itemId)
}

/** Record `value` for the item, dated now. */
export async function addValuePoint(supabase: SupabaseClient, itemId: string, value: number): Promise<void> {
  if (getClientDataBackend() === "neo4j") {
    await send(
      VALUE_HISTORY_PATH,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId, value }),
      },
      "Failed to add value record"
    )
    return
  }
  return addSupabaseValuePoint(supabase, itemId, value)
}

/** Re-date a value point. `recordedAt` is an ISO timestamp. */
export async function updateValuePointDate(
  supabase: SupabaseClient,
  recordId: string,
  recordedAt: string
): Promise<void> {
  if (getClientDataBackend() === "neo4j") {
    await send(
      `${VALUE_HISTORY_PATH}/${encodeURIComponent(recordId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recordedAt }),
      },
      "Failed to update value record"
    )
    return
  }
  return updateSupabaseValuePointDate(supabase, recordId, recordedAt)
}

export async function deleteValuePoint(supabase: SupabaseClient, recordId: string): Promise<void> {
  if (getClientDataBackend() === "neo4j") {
    await send(
      `${VALUE_HISTORY_PATH}/${encodeURIComponent(recordId)}`,
      { method: "DELETE" },
      "Failed to delete value record"
    )
    return
  }
  return deleteSupabaseValuePoint(supabase, recordId)
}
