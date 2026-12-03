import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import type { Tag, TagColor } from "@/lib/types"
import { deleteSupabaseTag, insertSupabaseTag, listSupabaseTags, updateSupabaseTag } from "./supabase"
import { DUPLICATE_TAG_MESSAGE, type TagCallResult } from "./types"

/**
 * Browser entry points for the tag settings page. Supabase mode keeps the
 * direct Supabase calls (RLS and the constraints apply); neo4j mode goes
 * through `/api/tags`, which takes the user from the session. Both answer with
 * the `{ data, error }` pair the page has always handled.
 */

const ROUTE = "/api/tags"

async function callRoute<T>(input: string, init?: RequestInit): Promise<TagCallResult<T>> {
  try {
    const response = await fetch(input, { cache: "no-store", ...init })
    const body = (await response.json().catch(() => null)) as unknown
    if (!response.ok) {
      const message =
        typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error
          : `Request failed (${response.status})`
      return { data: null, error: { code: message === DUPLICATE_TAG_MESSAGE ? "23505" : undefined, message } }
    }
    return { data: body as T, error: null }
  } catch (error) {
    return { data: null, error: { message: error instanceof Error ? error.message : String(error) } }
  }
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
}

/** The user's tags (unsorted in supabase mode, as before; callers sort). */
export async function loadTags(supabase: SupabaseClient, userId: string): Promise<TagCallResult<Tag[]>> {
  if (getClientDataBackend() === "neo4j") return callRoute<Tag[]>(ROUTE)
  const { data, error } = await listSupabaseTags(supabase, userId)
  return { data: (data as Tag[] | null) ?? null, error }
}

export async function createTag(
  supabase: SupabaseClient,
  userId: string,
  name: string,
  color: TagColor
): Promise<TagCallResult<Tag>> {
  if (getClientDataBackend() === "neo4j") return callRoute<Tag>(ROUTE, json("POST", { name, color }))
  const { data, error } = await insertSupabaseTag(supabase, userId, name, color)
  return { data: (data as Tag | null) ?? null, error }
}

export async function updateTag(
  supabase: SupabaseClient,
  userId: string,
  tagId: string,
  changes: { name: string; color: TagColor }
): Promise<TagCallResult<unknown>> {
  if (getClientDataBackend() === "neo4j") return callRoute<Tag>(ROUTE, json("PATCH", { id: tagId, ...changes }))
  const { data, error } = await updateSupabaseTag(supabase, userId, tagId, changes)
  return { data, error }
}

export async function deleteTag(
  supabase: SupabaseClient,
  userId: string,
  tagId: string
): Promise<TagCallResult<unknown>> {
  if (getClientDataBackend() === "neo4j") {
    return callRoute<{ deleted: boolean }>(`${ROUTE}?id=${encodeURIComponent(tagId)}`, { method: "DELETE" })
  }
  const { data, error } = await deleteSupabaseTag(supabase, userId, tagId)
  return { data, error }
}
