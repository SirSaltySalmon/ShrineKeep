import { ensureGraphUser } from "@/lib/graph/ensure-user"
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
export type BackendRpcResult = { data: any; error: any }
export type BackendRpc = (name: string, args: Record<string, unknown>) => PromiseLike<BackendRpcResult>

type RpcSource = { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<BackendRpcResult> }

/** Own keys only: `"toString" in registry` is true for every object. */
function hasGraphHandler(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(NEO4J_RPC_HANDLERS, name)
}

/** Run a graph handler and report failure the way supabase-js does: as `error`, never by throwing. */
export async function callGraphRpc(name: string, args: Record<string, unknown>): Promise<BackendRpcResult> {
  const load = hasGraphHandler(name) ? NEO4J_RPC_HANDLERS[name] : undefined
  if (!load) return { data: null, error: { message: `No Neo4j handler for ${name}` } }
  try {
    const handler = (await load()).default
    return { data: await handler(args), error: null }
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined
    return { data: null, error: { message: error instanceof Error ? error.message : String(error), code } }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USER_ARGUMENT = /(^|_)(actor|owner|target|viewer|user)_id$/

/**
 * The SQL functions find every account in `public.users`. A graph handler only finds users that have a
 * `User` node, which is created on first use, so make sure the accounts named in the arguments have one
 * before the handler runs. An id with no profile is left for the handler to answer as the SQL would.
 */
async function ensureGraphUsersNamedIn(args: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(args)
  for (let index = 0; index < keys.length; index++) {
    const value = args[keys[index]]
    if (!USER_ARGUMENT.test(keys[index]) || typeof value !== "string" || !UUID.test(value)) continue
    try {
      await ensureGraphUser(value.toLowerCase())
    } catch {
      // No such account, or the profile could not be read: the handler decides what that means.
    }
  }
}

export function getBackendRpc(service: RpcSource): BackendRpc {
  const passThrough: BackendRpc = (name, args) => service.rpc(name, args)
  if (getDataBackend() !== "neo4j") return passThrough
  return (name, args) =>
    hasGraphHandler(name) ? ensureGraphUsersNamedIn(args).then(() => callGraphRpc(name, args)) : passThrough(name, args)
}
