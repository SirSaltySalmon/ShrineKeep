export interface GcDependencies {
  rpc(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ data: unknown; error: unknown }>
  remove(bucket: string, objectPath: string, signal: AbortSignal): Promise<{ error: unknown }>
}

interface Claim {
  id: string
  bucket: string
  objectPath: string
  claimToken: string
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function claims(value: unknown, limit: number): { assets: Claim[]; examined: number } {
  const envelope = record(value)
  const data = record(envelope?.data)
  const assets = data?.assets
  if (envelope?.ok !== true || !Array.isArray(assets) || assets.length > limit) throw new Error("invalid_claim")
  // The neo4j claim handler reports how many it claimed, including the ones the graph held back.
  const examined = typeof data?.examined === "number" && data.examined >= assets.length ? data.examined : assets.length
  return {
    examined,
    assets: assets.map((value) => {
      const asset = record(value)
      if (
        !asset ||
        typeof asset.id !== "string" ||
        !uuid.test(asset.id) ||
        typeof asset.claimToken !== "string" ||
        !uuid.test(asset.claimToken) ||
        (asset.bucket !== "item-photos" && asset.bucket !== "avatars") ||
        typeof asset.objectPath !== "string" ||
        asset.objectPath.length > 512 ||
        !uuid.test(asset.objectPath.split("/")[0]) ||
        !asset.objectPath.includes("/") ||
        asset.objectPath.includes("..") ||
        asset.objectPath.includes("//")
      )
        throw new Error("invalid_claim")
      return { id: asset.id, bucket: asset.bucket, objectPath: asset.objectPath, claimToken: asset.claimToken }
    }),
  }
}

export interface GcBatchOptions {
  /** Claims per batch, 1..50 (default 4). Concurrent removals are capped by it. */
  limit?: number
  /** Only this account's assets. Neo4j mode only: the supabase-mode SQL takes no owner. */
  onlyOwner?: string
}

export interface GcCounts {
  claimed: number
  examined: number
  deleted: number
  retry: number
  deferred: number
}

/** One bounded durable batch. A crash/timeout leaves expiring claims for the next wakeup. */
export async function runMediaGc(
  deps: GcDependencies,
  signal = AbortSignal.timeout(20_000),
  options: GcBatchOptions = {}
): Promise<GcCounts> {
  const limit = options.limit ?? 4
  const args: Record<string, unknown> = { p_limit: limit }
  if (options.onlyOwner) args.p_only_owner = options.onlyOwner
  const claimed = await deps.rpc("media_claim_gc", args, signal)
  if (claimed.error) throw new Error("claim_failed")
  const { assets, examined } = claims(claimed.data, limit)
  const outcomes = await Promise.all(
    assets.map(async (asset) => {
      try {
        if (signal.aborted) return "deferred"
        let success = false
        try {
          const removed = await deps.remove(asset.bucket, asset.objectPath, signal)
          success = !removed.error
        } catch {
          /* A failed or uncertain removal retries idempotently. */
        }
        if (signal.aborted) return "deferred"
        const completed = await deps.rpc(
          "media_complete_gc",
          {
            p_asset_id: asset.id,
            p_claim_token: asset.claimToken,
            p_success: success,
          },
          signal
        )
        if (completed.error || record(completed.data)?.ok !== true) return "deferred"
        return success ? "deleted" : "retry"
      } catch {
        return "deferred"
      }
    })
  )
  return {
    claimed: assets.length,
    examined,
    deleted: outcomes.filter((value) => value === "deleted").length,
    retry: outcomes.filter((value) => value === "retry").length,
    deferred: outcomes.filter((value) => value === "deferred").length,
  }
}

export interface DrainResult extends GcCounts {
  batches: number
  /** Set when a batch failed; the counts cover the batches before it. */
  failed?: true
}

/** A batch is not started with less time than this left. */
const MIN_BATCH_MS = 5_000

/**
 * Run batches until the queue has nothing due (a batch examined nothing), the
 * time budget is spent, or a batch fails. Each batch gets the time left as its
 * deadline (at most 20 s), so claims a deadline cuts off expire and are
 * claimed again by a later run.
 */
export async function drainMediaGc(
  deps: GcDependencies,
  options: GcBatchOptions & { budgetMs: number; now?: () => number }
): Promise<DrainResult> {
  const now = options.now ?? Date.now
  const started = now()
  const total: DrainResult = { claimed: 0, examined: 0, deleted: 0, retry: 0, deferred: 0, batches: 0 }
  while (true) {
    const left = options.budgetMs - (now() - started)
    // Too little time for a batch to finish: stop on budget, do not start one that the deadline cuts off.
    if (left < MIN_BATCH_MS) break
    let batch: GcCounts
    try {
      batch = await runMediaGc(deps, AbortSignal.timeout(Math.min(20_000, left)), {
        limit: options.limit,
        onlyOwner: options.onlyOwner,
      })
    } catch {
      total.failed = true
      break
    }
    total.batches++
    total.claimed += batch.claimed
    total.examined += batch.examined
    total.deleted += batch.deleted
    total.retry += batch.retry
    total.deferred += batch.deferred
    if (batch.examined === 0 || batch.deferred > 0) break
  }
  return total
}

/** The cron bearer check. Returns the response to send when the caller is not allowed, or null. */
export async function rejectWorkerRequest(request: Request, secret: string | undefined): Promise<Response | null> {
  const headers = { "Cache-Control": "no-store" }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } })
  if (!secret || secret.length < 32) return new Response(null, { status: 503, headers })
  const supplied = request.headers.get("authorization") ?? ""
  if (supplied.length > 1024) return new Response(null, { status: 401, headers })
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))
  const [expected, received] = await Promise.all([digest(`Bearer ${secret}`), digest(supplied)])
  let difference = 0
  for (let index = 0; index < expected.length; index++) difference |= expected[index] ^ received[index]
  if (difference !== 0) return new Response(null, { status: 401, headers })
  return null
}
