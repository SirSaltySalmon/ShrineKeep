import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import type { Tag, TagColor } from "@/lib/types"

/**
 * The item dialog's own reads and its inline tag create. Supabase mode keeps
 * the direct browser queries it always made; neo4j mode goes through server
 * routes (the browser cannot reach the graph), which take the user from the
 * session.
 */

const MAX_TAGS_PER_USER = 256

/** Name of the wishlist target box, or null when it is not readable. */
export async function loadWishlistTargetBoxName(supabase: SupabaseClient, boxId: string): Promise<string | null> {
  if (getClientDataBackend() === "neo4j") {
    try {
      const res = await fetch(`/api/data/item-edit/box-name?box=${encodeURIComponent(boxId)}`, { cache: "no-store" })
      if (!res.ok) return null
      const body = (await res.json()) as { name?: unknown }
      return typeof body.name === "string" ? body.name : null
    } catch {
      return null
    }
  }
  const { data } = await supabase.from("boxes").select("name").eq("id", boxId).single()
  return data?.name ?? null
}

/** The signed-in user's tags, unsorted. Empty when signed out. */
export async function loadUserTags(supabase: SupabaseClient): Promise<Tag[]> {
  if (getClientDataBackend() === "neo4j") {
    try {
      const res = await fetch("/api/data/dashboard/tags", { cache: "no-store" })
      if (!res.ok) return []
      return (await res.json()) as Tag[]
    } catch {
      return []
    }
  }
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return []
  const { data } = await supabase.from("tags").select("*").eq("user_id", user.id)
  return (data ?? []) as Tag[]
}

/** `{ ok: false, message }` carries text fit to show the user; `message` null means "do nothing" (signed out). */
export type CreateTagResult = { ok: true; tag: Tag } | { ok: false; message: string | null }

/** Create a tag from the dialog's inline form. `name` is already trimmed and non-empty. */
export async function createTagInline(
  supabase: SupabaseClient,
  name: string,
  color: TagColor
): Promise<CreateTagResult> {
  if (getClientDataBackend() === "neo4j") {
    // POST /api/tags enforces the tag limit and the unique name itself.
    let res: Response
    try {
      res = await fetch("/api/tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, color }),
      })
    } catch {
      return { ok: false, message: "Could not reach the server. Check your connection and try again." }
    }
    const body = (await res.json().catch(() => null)) as (Tag & { error?: unknown }) | null
    if (res.status === 401) return { ok: false, message: null }
    if (!res.ok || !body) {
      return { ok: false, message: typeof body?.error === "string" ? body.error : "Failed to create tag" }
    }
    return { ok: true, tag: body }
  }

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { ok: false, message: null }
  const { count } = await supabase.from("tags").select("id", { count: "exact", head: true }).eq("user_id", user.id)
  if ((count ?? 0) >= MAX_TAGS_PER_USER) {
    return { ok: false, message: `Maximum ${MAX_TAGS_PER_USER} tags. Delete or rename some in Settings > Tags.` }
  }
  const { data: newTag, error } = await supabase
    .from("tags")
    .insert({ user_id: user.id, name, color })
    .select()
    .single()
  if (error) {
    return { ok: false, message: error.code === "23505" ? "A tag with this name already exists." : error.message }
  }
  if (!newTag) return { ok: false, message: null }
  return { ok: true, tag: newTag as Tag }
}
