import { getDataBackend } from "../backend"
import { NEO4J_RPC_HANDLERS } from "./neo4j/registry"

/**
 * The transport the sharing, social and media cores already take: a function
 * from an SQL function name and its arguments to `{ data, error }`.
 *
 * In `supabase` mode it is exactly `service.rpc`. In `neo4j` mode, names that
 * have a handler in `./neo4j/` are answered from the graph with the same JSON
 * the SQL function returns; every other name still goes to Postgres (uploads,
 * the asset registry and other things that stay on Supabase).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mirrors supabase-js, whose rpc() result is untyped */
export type BackendRpcResult = { data: any; error: any }
/* eslint-enable @typescript-eslint/no-explicit-any */
export type BackendRpc = (name: string, args: Record<string, unknown>) => PromiseLike<BackendRpcResult>

type RpcSource = { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<BackendRpcResult> }

/** Run a graph handler and report failure the way supabase-js does: as `error`, never by throwing. */
export async function callGraphRpc(name: string, args: Record<string, unknown>): Promise<BackendRpcResult> {
  const load = NEO4J_RPC_HANDLERS[name]
  if (!load) return { data: null, error: { message: `No Neo4j handler for ${name}` } }
  try {
    const handler = (await load()).default
    return { data: await handler(args), error: null }
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined
    return { data: null, error: { message: error instanceof Error ? error.message : String(error), code } }
  }
}

export function getBackendRpc(service: RpcSource): BackendRpc {
  const passThrough: BackendRpc = (name, args) => service.rpc(name, args)
  if (getDataBackend() !== "neo4j") return passThrough
  return (name, args) => (name in NEO4J_RPC_HANDLERS ? callGraphRpc(name, args) : passThrough(name, args))
}
