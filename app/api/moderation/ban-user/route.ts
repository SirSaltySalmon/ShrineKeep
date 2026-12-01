import type { NextRequest } from "next/server"
import { purgeAccountGraph } from "@/lib/data/account"
import { getDataBackend } from "@/lib/data/backend"
import { cancelUserProSubscription } from "@/lib/moderation/cancel-user-subscription"
import { deleteUserStorage } from "@/lib/moderation/delete-user-storage"
import { requireModerator } from "@/lib/moderation/moderator-session"
import {
  moderationJsonResponse,
  moderationOptionsResponse,
} from "@/lib/moderation/request-auth"
import { sendBanEmail } from "@/lib/moderation/send-ban-email"
import { captureRouteException } from "@/lib/monitoring/sentry"
import { createSupabaseServiceClient } from "@/lib/supabase/service"

export const runtime = "nodejs"

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function OPTIONS(request: NextRequest) {
  return moderationOptionsResponse(request)
}

/**
 * POST /api/moderation/ban-user
 * Requires signed-in user whose email is on MODERATOR_EMAILS (session verified server-side).
 * Cancels Pro in Stripe, sends ban email, purges storage, deletes Auth user (DB cascades).
 * In neo4j mode the user's graph is deleted before the Auth user (see the graph step below).
 *
 * Body: { "user_id": "<uuid>" }
 */
export async function POST(request: NextRequest) {
  const mod = await requireModerator(request)
  if (!mod.ok) {
    return mod.response
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return moderationJsonResponse(request, { error: "Invalid JSON body" }, 400)
  }

  const userId =
    body && typeof body === "object" && "user_id" in body
      ? (body as { user_id: unknown }).user_id
      : undefined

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

  let itemPhotosDeleted = 0
  let avatarsDeleted = 0
  let storagePurgeSkipped = false
  try {
    const counts = await deleteUserStorage(supabase, userId)
    itemPhotosDeleted = counts.itemPhotosDeleted
    avatarsDeleted = counts.avatarsDeleted
    storagePurgeSkipped = counts.skipped === true
  } catch (err) {
    const message = err instanceof Error ? err.message : "Storage purge failed"
    console.error("[moderation/ban-user] Storage step failed:", message, err)
    captureRouteException(err, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: "purge_storage",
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
        },
      },
      500
    )
  }

  // Neo4j mode: the graph has no cascade from auth.users, so the user's graph is deleted here.
  // It goes first: while the Auth user exists this route can be retried, and the graph delete is
  // idempotent; if it ran after the Auth delete and failed, nothing could find the orphan again.
  // The id is the verified Auth user's, not the request field.
  const targetId = authData.user.id
  try {
    await purgeAccountGraph(targetId)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Graph delete failed"
    console.error("[moderation/ban-user] Graph step failed:", message, err)
    captureRouteException(err, {
      area: "moderation",
      route: "/api/moderation/ban-user",
      userId: moderatorId,
      tags: {
        operation: "ban_user",
        step: "delete_graph",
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
          item_photos_deleted: itemPhotosDeleted,
          avatars_deleted: avatarsDeleted,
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

  return moderationJsonResponse(request, {
    ok: true,
    email_sent: true,
    include_subscription_cancelled_notice: includeSubscriptionCancelledNotice,
    deleted_storage: {
      item_photos: itemPhotosDeleted,
      avatars: avatarsDeleted,
    },
    // Neo4j mode without GRAPH_OWNS_STORAGE: nothing was queued (the files are shared with Postgres).
    ...(storagePurgeSkipped ? { storage_purge_skipped: true } : {}),
  }, 200)
}
