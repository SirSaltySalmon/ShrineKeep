import { writesFrozen, writesFrozenResponse } from "@/lib/judge/require-mutable-user"
import type { NextRequest } from "next/server"
import { purgeAccountGraph } from "@/lib/data/account"
import { getDataBackend } from "@/lib/data/backend"
import { cancelUserProSubscription } from "@/lib/moderation/cancel-user-subscription"
import { AccountPurgeError, purgeQueuedAccount } from "@/lib/judge/purge-account"
import { requireModerator } from "@/lib/moderation/moderator-session"
import { moderationJsonResponse, moderationOptionsResponse } from "@/lib/moderation/request-auth"
import { sendBanEmail } from "@/lib/moderation/send-ban-email"
import { captureRouteException } from "@/lib/monitoring/sentry"
import { createSupabaseServiceClient } from "@/lib/supabase/service"

export const runtime = "nodejs"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function OPTIONS(request: NextRequest) {
  return moderationOptionsResponse(request)
}

/**
 * POST /api/moderation/ban-user
 * Requires signed-in user whose email is on MODERATOR_EMAILS (session verified server-side).
 * Cancels Pro in Stripe, sends ban email, then purges the account (graph, then storage; see
 * `purgeQueuedAccount`) and deletes the Auth user last (DB cascades; the `public.users` delete
 * trigger queues the account for the daily sweep, which finishes anything left over).
 *
 * Body: { "user_id": "<uuid>" }
 */
export async function POST(request: NextRequest) {
  const mod = await requireModerator(request)
  if (!mod.ok) {
    return mod.response
  }
  if (writesFrozen()) return writesFrozenResponse()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return moderationJsonResponse(request, { error: "Invalid JSON body" }, 400)
  }

  const userId =
    body && typeof body === "object" && "user_id" in body ? (body as { user_id: unknown }).user_id : undefined

  if (typeof userId !== "string" || !UUID_RE.test(userId)) {
    return moderationJsonResponse(request, { error: "user_id must be a valid UUID" }, 400)
  }

  const supabase = createSupabaseServiceClient()
  const moderatorId = mod.user.id

  const { data: authData, error: authLookupError } = await supabase.auth.admin.getUserById(userId)

  if (authLookupError || !authData?.user) {
    return moderationJsonResponse(request, { error: "User not found" }, 404)
  }

  const email = authData.user.email?.trim()
  if (!email) {
    return moderationJsonResponse(
      request,
      {
        error: "User has no email address; cannot send ban notice or proceed safely.",
      },
      400
    )
  }

  let includeSubscriptionCancelledNotice = false
  try {
    const subResult = await cancelUserProSubscription(supabase, userId)
    includeSubscriptionCancelledNotice = subResult.includeSubscriptionCancelledNotice
  } catch (err) {
    const message = err instanceof Error ? err.message : "Stripe cancellation failed"
    console.error("[moderation/ban-user] Stripe step failed:", message, err)
    captureRouteException(err, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: "stripe_cancel",
      },
      extra: {
        target_user_id: userId,
      },
    })
    return moderationJsonResponse(request, { error: message }, 502)
  }

  try {
    await sendBanEmail({
      to: email,
      includeSubscriptionCancelledNotice,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to send ban email"
    console.error("[moderation/ban-user] Email step failed:", message, err)
    captureRouteException(err, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: "send_email",
      },
      extra: {
        target_user_id: userId,
      },
    })
    return moderationJsonResponse(request, { error: message }, 502)
  }

  // Graph first, then storage (see `purgeQueuedAccount`): while the Auth user exists this route
  // can be retried and both steps are idempotent; if they ran after the Auth delete and failed,
  // the purge queue row the delete trigger writes makes the daily sweep finish them.
  // The id is the verified Auth user's, not the request field.
  const targetId = authData.user.id
  let itemPhotosDeleted = 0
  let avatarsDeleted = 0
  let storagePurgeSkipped = false
  try {
    // No queue row exists yet: the Auth delete below writes it (trigger) for the sweep.
    const outcome = await purgeQueuedAccount(targetId, { service: supabase, leaveQueueRow: true })
    itemPhotosDeleted = outcome.itemPhotosDeleted
    avatarsDeleted = outcome.avatarsDeleted
    storagePurgeSkipped = outcome.storageSkipped
  } catch (err) {
    const step = err instanceof AccountPurgeError ? err.step : "graph"
    const fallback = step === "graph" ? "Graph delete failed" : "Storage purge failed"
    const message = err instanceof Error && err.message ? err.message : fallback
    console.error(`[moderation/ban-user] ${step} step failed:`, message, err)
    captureRouteException(err instanceof AccountPurgeError ? err.original : err, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: step === "graph" ? "delete_graph" : "purge_storage",
      },
      extra: {
        target_user_id: targetId,
      },
    })
    return moderationJsonResponse(
      request,
      {
        error: message,
        partial: {
          stripe_subscription_addressed: true,
          email_sent: true,
          // Neo4j mode: the collection is already gone from the graph; retry to finish the ban.
          ...(step !== "graph" && getDataBackend() === "neo4j" ? { graph_deleted: true } : {}),
        },
      },
      500
    )
  }

  const { error: deleteError } = await supabase.auth.admin.deleteUser(userId)

  if (deleteError) {
    const message = deleteError.message || "Failed to delete user"
    console.error("[moderation/ban-user] deleteUser failed:", message, deleteError)
    captureRouteException(deleteError, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: "delete_auth_user",
      },
      extra: {
        target_user_id: userId,
      },
    })
    return moderationJsonResponse(
      request,
      {
        error: message,
        partial: {
          stripe_subscription_addressed: true,
          email_sent: true,
          item_photos_deleted: itemPhotosDeleted,
          avatars_deleted: avatarsDeleted,
          // Neo4j mode: the collection is already gone from the graph; retry to finish the ban.
          ...(getDataBackend() === "neo4j" ? { graph_deleted: true, retry_required: true } : {}),
        },
      },
      500
    )
  }

  // A request the banned user made between the two deletes may have recreated an empty User
  // node through ensureGraphUser; sweep it. Best effort: the account is already gone.
  try {
    await purgeAccountGraph(targetId)
  } catch (err) {
    console.error("[moderation/ban-user] Graph re-sweep failed:", err)
  }

  return moderationJsonResponse(
    request,
    {
      ok: true,
      email_sent: true,
      include_subscription_cancelled_notice: includeSubscriptionCancelledNotice,
      deleted_storage: {
        item_photos: itemPhotosDeleted,
        avatars: avatarsDeleted,
      },
      // Neo4j mode without GRAPH_OWNS_STORAGE: nothing was queued (the files are shared with Postgres).
      ...(storagePurgeSkipped ? { storage_purge_skipped: true } : {}),
    },
    200
  )
}
