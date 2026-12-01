import type { GcDependencies } from "./gc-worker"

type RpcResult = { data: unknown; error: unknown }
type StorageClient = {
  rpc(name: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): PromiseLike<RpcResult> }
  storage: { from(bucket: string): { remove(paths: string[]): PromiseLike<{ error: unknown }> } }
}

/**
 * Picks the store that answers each RPC, given the Postgres transport: the
 * Next route passes `getBackendRpc` from `lib/data/rpc` (in neo4j mode the
 * `media_*` names it has graph handlers for are answered there). Injected
 * rather than imported so the Deno Edge function can keep importing this file.
 */
export type GcRpcRouter = (source: { rpc(name: string, args: Record<string, unknown>): PromiseLike<RpcResult> }) =>
  (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>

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

/** Shared Storage/RPC adapter for the Edge function and the Next cron route. */
export function createMediaGcDependencies(client: StorageClient, route?: GcRpcRouter): GcDependencies {
  return {
    rpc: async (name, args, signal) => {
      if (signal.aborted) throw new Error("deadline")
      if (!route) return await client.rpc(name, args).abortSignal(signal)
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
