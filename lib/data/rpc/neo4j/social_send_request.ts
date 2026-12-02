import { graphWrite, rows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { lockAccounts, NOW, publishable, revisionPayload, socialMutate, uuidArg } from "./social_shared"

/**
 * Neo4j port of `public.social_send_request(actor_id, target_id,
 * idempotency_key)` (final definition: `20260907144600_social_list_reads.sql`).
 *
 * The idempotency wrapper around `social_mutate(..., 'send_request')`. Only a
 * successful send leaves a receipt (a `SocialReceipt` node linked to the actor
 * by `HAS_SOCIAL_RECEIPT`); the same key and target then replays ok without
 * writing, and the same key with another target is `idempotency_conflict`.
 */
const RECEIPT = `
OPTIONAL MATCH (a:User {id: $actorId})
RETURN ${publishable("a")} AS actorPublishable,
  COLLECT {
    MATCH (a)-[:HAS_SOCIAL_RECEIPT]->(r:SocialReceipt {idempotency_key: $key})
    RETURN r.target_id
  }[0] AS receiptTarget`

const RECORD = `
MATCH (a:User {id: $actorId})
CREATE (a)-[:HAS_SOCIAL_RECEIPT]->(:SocialReceipt {actor_id: a.id, idempotency_key: $key, target_id: $targetId, created_at: ${NOW}})`

const handler: GraphRpcHandler = async (args) => {
  const actorId = uuidArg(args.actor_id)
  const targetId = uuidArg(args.target_id)
  const key = uuidArg(args.idempotency_key)
  if (actorId === null) return fail("authentication_required", 401)
  if (targetId === null || key === null || actorId === targetId) return fail("invalid_input", 400)

  return graphWrite(async (tx) => {
    await lockAccounts(tx, actorId, targetId)
    const [state] = await rows(tx, RECEIPT, { actorId, key })
    if (state.actorPublishable !== true) return fail("mutation_forbidden", 403)
    if (state.receiptTarget !== null && state.receiptTarget !== undefined) {
      if (state.receiptTarget !== targetId) return fail("idempotency_conflict", 409)
      return ok(await revisionPayload(tx, actorId))
    }
    const result = await socialMutate(tx, actorId, targetId, "send_request", null, null)
    if ((result as { ok?: unknown }).ok === true) await rows(tx, RECORD, { actorId, key, targetId })
    return result
  })
}

export default handler
