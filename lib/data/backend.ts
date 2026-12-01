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

/** Browser-side switch. Only `NEXT_PUBLIC_` variables reach the client bundle. */
export function getClientDataBackend(): DataBackend {
  return process.env.NEXT_PUBLIC_DATA_BACKEND === "neo4j" ? "neo4j" : "supabase"
}
