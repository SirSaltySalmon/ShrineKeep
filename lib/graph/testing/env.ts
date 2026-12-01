/**
 * Connection details for the local experiment stack in `bench/docker-compose.yml`.
 * These are throwaway local values, not secrets. Tests and benchmarks use them
 * instead of `.env.local`, so they can never reach the hosted project or Aura.
 */
export const LOCAL_STACK = {
  pgUrl: process.env.GRAPH_LOCAL_PG_URL ?? "postgres://postgres:shrinekeep-local@127.0.0.1:15432/shrinekeep",
  postgrestUrl: process.env.GRAPH_LOCAL_POSTGREST_URL ?? "http://127.0.0.1:15433",
  jwtSecret: "shrinekeep-local-jwt-secret-not-a-real-secret-0123456789",
  neo4j: {
    uri: process.env.GRAPH_LOCAL_NEO4J_URI ?? "bolt://127.0.0.1:17687",
    username: "neo4j",
    password: "shrinekeep-local",
    database: "neo4j",
  },
} as const

/** Point the graph driver at the local stack. Call before anything imports `lib/graph/driver`. */
export function pointGraphAtLocalStack(): void {
  process.env.NEO4J_URI = LOCAL_STACK.neo4j.uri
  process.env.NEO4J_USERNAME = LOCAL_STACK.neo4j.username
  process.env.NEO4J_PASSWORD = LOCAL_STACK.neo4j.password
  process.env.NEO4J_DATABASE = LOCAL_STACK.neo4j.database
}
