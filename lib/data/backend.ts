/**
 * Which store serves the domain data (boxes, items, tags, value history,
 * social graph, sharing). Auth, storage buckets, billing and theme settings
 * stay on Supabase in both modes.
 *
 * `supabase` is the default and behaves exactly as before the experiment.
 */
export type DataBackend = "supabase" | "neo4j"

/** Server-side switch. */
export function getDataBackend(): DataBackend {
  const value = process.env.DATA_BACKEND ?? process.env.NEXT_PUBLIC_DATA_BACKEND
  return value === "neo4j" ? "neo4j" : "supabase"
}

/**
 * Whether neo4j mode may delete files from Supabase Storage.
 *
 * Off by default. The graph is filled by copying from Postgres, so the same
 * image file is referenced from both stores; deleting it because the graph no
 * longer needs it would break the photo in supabase mode. Every neo4j-mode
 * code path that removes storage objects must check this first and skip the
 * removal when it is false. Set `GRAPH_OWNS_STORAGE=true` only once Postgres
 * no longer holds the photo rows.
 */
export function graphMayDeleteStorage(): boolean {
  return process.env.GRAPH_OWNS_STORAGE === "true"
}

/** Browser-side switch. Only `NEXT_PUBLIC_` variables reach the client bundle. */
export function getClientDataBackend(): DataBackend {
  return process.env.NEXT_PUBLIC_DATA_BACKEND === "neo4j" ? "neo4j" : "supabase"
}
