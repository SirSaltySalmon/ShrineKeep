import { getBackendRpc } from "@/lib/data/rpc"
import type { GcDependencies } from "./gc-worker"

type RpcResult = { data: unknown; error: unknown }
type StorageClient = {
  rpc(name: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): PromiseLike<RpcResult> }
  storage: { from(bucket: string): { remove(paths: string[]): PromiseLike<{ error: unknown }> } }
}

/**
 * Picks the store that answers each RPC, given the Postgres transport.
 * `getBackendRpc` from `lib/data/rpc` by default: in supabase mode it passes
 * every call straight to Postgres; in neo4j mode the `media_*` names it has
 * graph handlers for (the claim, which asks the graph) are answered there.
 */
export type GcRpcRouter = (source: {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<RpcResult>
}) => (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>

/** Rejects when `signal` aborts, for calls the router answers without a fetch to attach the signal to. */
function untilAborted<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("deadline"))
    signal.addEventListener("abort", onAbort, { once: true })
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

/**
 * Storage/RPC adapter for every GC caller (the cron route, account purges).
 * Always routed: there is no unrouted path that could claim graph-referenced
 * files from Postgres alone in neo4j mode.
 */
export function createMediaGcDependencies(client: StorageClient, route: GcRpcRouter = getBackendRpc): GcDependencies {
  return {
    rpc: async (name, args, signal) => {
      if (signal.aborted) throw new Error("deadline")
      // Postgres calls keep their abort signal; graph-answered calls stop waiting at the deadline.
      const routed = route({ rpc: (rpcName, rpcArgs) => client.rpc(rpcName, rpcArgs).abortSignal(signal) })
      return await untilAborted(routed(name, args), signal)
    },
    remove: async (bucket, objectPath, signal) => {
      if (signal.aborted) throw new Error("deadline")
      return await client.storage.from(bucket).remove([objectPath])
    },
  }
}
