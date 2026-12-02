import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import { getSupabasePickerLevel, updateSupabaseBoxIdentity } from "./supabase"
import type { BoxIdentity, BoxPickerLevel } from "./types"

/**
 * Browser entry points for the box dialogs. Supabase mode keeps the direct
 * Supabase calls; neo4j mode goes through `app/api/data/boxes/**`, which takes
 * the user from the session.
 */

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null
  return typeof body?.error === "string" ? body.error : fallback
}

/** Rename / redescribe one of the signed-in user's boxes. */
export async function updateBoxIdentity(
  supabase: SupabaseClient,
  boxId: string,
  identity: BoxIdentity
): Promise<void> {
  if (getClientDataBackend() === "neo4j") {
    const response = await fetch(`/api/data/boxes/${encodeURIComponent(boxId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(identity),
    })
    if (!response.ok) throw new Error(await errorMessage(response, "Failed to save box"))
    return
  }
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) throw new Error("Not signed in")
  await updateSupabaseBoxIdentity(supabase, user.id, boxId, identity)
}

/** One level of the box picker. Null when nobody is signed in. */
export async function loadBoxPickerLevel(
  supabase: SupabaseClient,
  boxId: string | null
): Promise<BoxPickerLevel | null> {
  if (getClientDataBackend() === "neo4j") {
    const query = boxId ? `?boxId=${encodeURIComponent(boxId)}` : ""
    const response = await fetch(`/api/data/boxes/picker${query}`)
    if (response.status === 401) return null
    if (!response.ok) throw new Error(await errorMessage(response, "Failed to load boxes"))
    return (await response.json()) as BoxPickerLevel
  }
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return null
  return getSupabasePickerLevel(supabase, user.id, boxId)
}
