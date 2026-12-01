import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import { createSupabaseSearch, listTagsFromSupabase } from "./supabase"
import type { ItemRow, TagRow } from "./types"

/** The reads the search page makes from the browser. */
export interface SearchBrowserReads {
  /** Rejects when the query fails; the page then shows no results, as before. */
  searchItems(userId: string, term: string): Promise<ItemRow[]>
  /** Never rejects: an error gives an empty list, as before. */
  listTags(userId: string): Promise<TagRow[]>
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" })
  if (!res.ok) {
    let message = `Request failed (${res.status})`
    try {
      const body = (await res.json()) as { error?: unknown }
      if (typeof body.error === "string") message = body.error
    } catch {
      /* keep the generic message */
    }
    throw new Error(message)
  }
  return (await res.json()) as T
}

/**
 * Neo4j mode: the browser cannot reach the graph, so items come from
 * `/api/data/search/items` (same rows, shape and order as the Supabase query)
 * and tags from the dashboard's `/api/data/dashboard/tags`. The user is the
 * session's, never a parameter.
 */
function createRouteSearch(): SearchBrowserReads {
  return {
    searchItems: (_userId, term) => {
      const queryText = (term || "").trim()
      const url = queryText
        ? `/api/data/search/items?${new URLSearchParams({ q: queryText }).toString()}`
        : "/api/data/search/items"
      return getJson<ItemRow[]>(url)
    },
    listTags: () =>
      getJson<TagRow[]>("/api/data/dashboard/tags").catch((error: unknown) => {
        console.error("Error loading tags:", error)
        return []
      }),
  }
}

/** Supabase mode: today's direct browser queries. Neo4j mode: the data routes. */
export function getSearchBrowserReads(supabase: SupabaseClient): SearchBrowserReads {
  if (getClientDataBackend() === "neo4j") return createRouteSearch()
  const data = createSupabaseSearch(supabase)
  return {
    searchItems: (userId, term) => data.searchItems(userId, term),
    listTags: (userId) => listTagsFromSupabase(supabase, userId),
  }
}
