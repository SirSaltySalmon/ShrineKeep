import type { SupabaseClient } from "@supabase/supabase-js"
import { getClientDataBackend } from "@/lib/data/backend"
import { boxTreeResultFromResponse } from "@/lib/dashboard/box-tree"
import type { Box } from "@/lib/types"
import { createSupabaseDashboard } from "./supabase"
import type { DashboardData } from "./types"

export { loadBoxPathFromSupabase } from "./supabase"

/** The dashboard reads the browser makes while the owner navigates. */
export type DashboardBrowserReads = Pick<
  DashboardData,
  "listFolderBoxes" | "listFolderItems" | "listWishlistForBox" | "listTags" | "loadBoxTree"
>

const BASE = "/api/data/dashboard"

async function getJson<T>(path: string, params: Record<string, string | null | undefined> = {}): Promise<T> {
  const search = new URLSearchParams()
  Object.keys(params).forEach((key) => {
    const value = params[key]
    if (value) search.set(key, value)
  })
  const query = search.toString()
  const res = await fetch(query ? `${BASE}/${path}?${query}` : `${BASE}/${path}`, { cache: "no-store" })
  if (!res.ok) {
    let message = `Failed to load ${path}`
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
 * Neo4j mode: the browser cannot reach the graph, so each read is one call to
 * a route under `/api/data/dashboard` that answers with the same rows the
 * Supabase query returns. The user is the session's, never a parameter.
 */
function createRouteDashboard(): DashboardBrowserReads {
  return {
    listFolderBoxes: (_userId, parentBoxId) => getJson("boxes", { parent: parentBoxId }),
    listFolderItems: (_userId, boxId, search) => getJson("items", { box: boxId, q: search }),
    listWishlistForBox: (_userId, boxId) => getJson("wishlist", { box: boxId }),
    listTags: () => getJson("tags"),
    loadBoxTree: async (_userId, haveRevision) =>
      boxTreeResultFromResponse(await getJson<unknown>("tree", { have: haveRevision })),
  }
}

/** Supabase mode: today's direct browser queries. Neo4j mode: the data routes. */
export function getDashboardBrowserReads(supabase: SupabaseClient): DashboardBrowserReads {
  return getClientDataBackend() === "neo4j" ? createRouteDashboard() : createSupabaseDashboard(supabase)
}

/** Neo4j mode breadcrumbs: the whole root-first chain from one traversal. */
export async function fetchBoxPath(boxId: string | null): Promise<Box[]> {
  if (!boxId) return []
  return getJson<Box[]>("path", { box: boxId })
}
