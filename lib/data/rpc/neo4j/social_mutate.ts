import { graphWrite } from "@/lib/graph/tx"
import type { GraphRpcHandler } from "./shared"
import { bigintArg, socialMutate, textArg, uuidArg } from "./social_shared"

/**
 * Neo4j port of `public.social_mutate(actor_id, target_id, operation,
 * expected_request_id, expected_version)` (final definition:
 * `20260907144600_social_list_reads.sql`).
 *
 * The friendship state machine: send_request, accept, decline, cancel,
 * unfriend, block, unblock. Both accounts are locked in id order, checks run in
 * the SQL order and return before anything is written, and both accounts'
 * `sharing_revision` is bumped on success. Like the SQL, a send to a pair that
 * already has a request (in either direction) or a friendship answers ok with
 * the current revision and changes nothing; it never auto-accepts.
 */
const handler: GraphRpcHandler = async (args) => {
  // PostgREST casts every argument before the function body runs.
  const actorId = uuidArg(args.actor_id)
  const targetId = uuidArg(args.target_id)
  const operation = textArg(args.operation)
  const expectedRequestId = uuidArg(args.expected_request_id)
  const expectedVersion = bigintArg(args.expected_version)
  return graphWrite((tx) => socialMutate(tx, actorId, targetId, operation, expectedRequestId, expectedVersion))
}

export default handler
