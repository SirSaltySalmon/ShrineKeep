import type { NextRequest } from "next/server"
import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getBackendRpc } from "@/lib/data/rpc"
import { getDataBackend } from "@/lib/data/backend"
import { ownerSharingReadsFromRecord, saveProfileSettingsToGraph } from "@/lib/data/account"
import type { GraphProfileSettingsChange } from "@/lib/data/account/neo4j"
import { copyDisplayNameToPostgres } from "@/lib/data/account/postgres-name"
import { generateShareToken } from "@/lib/settings"
import type { Theme } from "@/lib/types"
import { isThemeRadius, normalizeStoredTheme, sanitizeTheme } from "@/lib/theme-colors"
import { FONT_OPTIONS } from "@/lib/fonts"
import type { FontFamilyId } from "@/lib/fonts"
import { NAME_MAX_LENGTH, NAME_MAX_MESSAGE } from "@/lib/validation"
import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { assertNotSandbox } from "@/lib/judge/sandbox"
import { createSharingMutationCore } from "@/lib/sharing/server/mutation-core"

export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: settings, error } = await supabase.from("user_settings").select("*").eq("user_id", user.id).single()

    if (error && error.code !== "PGRST116") {
      // PGRST116 is "not found" - that's okay, we'll return defaults
      throw error
    }

    if (!settings) {
      return NextResponse.json(
        await attachOwnerSharing(
          user.id,
          {
            user_id: user.id,
            color_scheme: null,
            header_font_family: "Inter",
            body_font_family: "Inter",
            border_radius: null,
            graph_overlay: null,
            wishlist_link_enabled: false,
            wishlist_share_token: null,
            wishlist_apply_colors: false,
            ai_widget_visible: true,
            dashboard_demo_prompt_dismissed: false,
            ai_tutorial_reset_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { strict: true }
        )
      )
    }

    // Merge stored display prefs into color_scheme for clients (graph_overlay is separate).
    settings.color_scheme = normalizeStoredTheme(settings.color_scheme, settings.border_radius)

    return NextResponse.json(await attachOwnerSharing(user.id, withoutRecordColumns(settings), { strict: true }))
  } catch (error) {
    console.error("Error fetching settings:", error)
    return NextResponse.json({ error: "Failed to fetch settings" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const body = await request.json()
    const {
      theme,
      color_scheme,
      header_font_family,
      body_font_family,
      border_radius,
      graph_overlay,
      wishlist_link_enabled,
      wishlist_apply_colors,
      regenerate_wishlist_token,
      ai_widget_visible,
      restart_ai_tutorial,
      name: displayName,
      avatar_url: avatarUrl,
    } = body

    // `theme` and `color_scheme` are the same field. An object replaces the saved theme (only
    // what sanitizeTheme() keeps is stored); null clears it; leaving both out changes nothing.
    const themePayload: unknown = theme !== undefined ? theme : color_scheme
    const sanitizedTheme = sanitizeTheme(themePayload)
    if (themePayload !== undefined && themePayload !== null && !sanitizedTheme) {
      return NextResponse.json({ error: "Invalid theme format" }, { status: 400 })
    }

    const updateData: {
      color_scheme?: Theme | null
      header_font_family?: string
      body_font_family?: string
      border_radius?: string | null
      graph_overlay?: boolean | null
      wishlist_link_enabled?: boolean
      wishlist_share_token?: string | null
      wishlist_apply_colors?: boolean
      ai_widget_visible?: boolean
      dashboard_demo_prompt_dismissed?: boolean
      ai_tutorial_reset_at?: string
    } = {}

    for (const value of [ai_widget_visible, restart_ai_tutorial]) {
      if (value !== undefined && typeof value !== "boolean") {
        return NextResponse.json({ error: "AI preferences must be booleans" }, { status: 400 })
      }
    }
    if (ai_widget_visible !== undefined) updateData.ai_widget_visible = ai_widget_visible
    if (restart_ai_tutorial === true) {
      updateData.dashboard_demo_prompt_dismissed = false
      updateData.ai_widget_visible = true
      updateData.ai_tutorial_reset_at = new Date().toISOString()
    }

    if (sanitizedTheme) {
      updateData.color_scheme = sanitizedTheme
      // The legacy column wins on read, so keep it in step with the theme's radius.
      updateData.border_radius = sanitizedTheme.radius
    } else if (themePayload === null) {
      updateData.color_scheme = null
      updateData.border_radius = null
    }

    const validFontValues = new Set(FONT_OPTIONS.map((o) => o.value))
    if (header_font_family !== undefined) {
      updateData.header_font_family = validFontValues.has(header_font_family as FontFamilyId)
        ? header_font_family
        : "Inter"
    }
    if (body_font_family !== undefined) {
      updateData.body_font_family = validFontValues.has(body_font_family as FontFamilyId) ? body_font_family : "Inter"
    }
    if (typeof border_radius === "string") {
      // Anything that is not an allowed radius, the empty string included, clears the override.
      updateData.border_radius = isThemeRadius(border_radius) ? border_radius : null
    }
    if (graph_overlay !== undefined) {
      updateData.graph_overlay = Boolean(graph_overlay)
    }

    // In neo4j mode the User node is the record for the name and the wishlist link and token:
    // they go to one locked graph statement below, never to user_settings.
    const graphOwnsProfile = getDataBackend() === "neo4j"
    const graphChange: GraphProfileSettingsChange = {}

    // Wishlist share token is server-only: never accept from client; generate or clear on server.
    if (regenerate_wishlist_token) {
      if (graphOwnsProfile) graphChange.regenerate_wishlist_token = true
      else updateData.wishlist_share_token = generateShareToken()
    } else if (wishlist_link_enabled !== undefined) {
      if (wishlist_link_enabled) {
        const sandbox = await assertNotSandbox(supabase, user.id)
        if (!sandbox.ok) {
          return NextResponse.json({ error: sandbox.error }, { status: sandbox.status })
        }
      }
      if (graphOwnsProfile) {
        graphChange.wishlist_link_enabled = Boolean(wishlist_link_enabled)
      } else {
        const { data: existing } = await supabase
          .from("user_settings")
          .select("wishlist_share_token")
          .eq("user_id", user.id)
          .single()
        updateData.wishlist_link_enabled = wishlist_link_enabled
        if (wishlist_link_enabled && !existing?.wishlist_share_token) {
          updateData.wishlist_share_token = generateShareToken()
        }
      }
    }

    if (wishlist_apply_colors !== undefined) {
      updateData.wishlist_apply_colors = wishlist_apply_colors
    }

    if (typeof displayName === "string" && displayName.trim().length > NAME_MAX_LENGTH) {
      return NextResponse.json({ error: NAME_MAX_MESSAGE }, { status: 400 })
    }

    // Upsert settings
    const { data: updated, error } = await supabase
      .from("user_settings")
      .upsert(
        {
          user_id: user.id,
          ...updateData,
        },
        {
          onConflict: "user_id",
        }
      )
      .select()
      .single()

    if (error) throw error

    // Update display name and/or avatar in public.users if provided
    const userUpdates: { name?: string; avatar_url?: string | null; updated_at: string } = {
      updated_at: new Date().toISOString(),
    }
    if (typeof displayName === "string") {
      userUpdates.name = displayName.trim()
    }
    if (avatarUrl !== undefined) {
      const allowed =
        avatarUrl === null ||
        avatarUrl === "" ||
        (typeof avatarUrl === "string" &&
          avatarUrl.startsWith(
            `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}/storage/v1/object/public/avatars/${user.id}/`
          ))
      userUpdates.avatar_url = allowed ? avatarUrl || null : null
    }
    if (!graphOwnsProfile) {
      if (userUpdates.name !== undefined || userUpdates.avatar_url !== undefined) {
        const { error: userError } = await supabase.from("users").update(userUpdates).eq("id", user.id)
        if (userError) throw userError
      }
      return NextResponse.json(await attachOwnerSharing(user.id, updated))
    }

    // neo4j mode. Postgres owns the avatar, so it is saved there first; the node keeps a copy.
    if (userUpdates.avatar_url !== undefined) {
      const { error: userError } = await supabase
        .from("users")
        .update({ avatar_url: userUpdates.avatar_url, updated_at: userUpdates.updated_at })
        .eq("id", user.id)
      if (userError) throw userError
      graphChange.avatar_url = userUpdates.avatar_url
    }
    if (userUpdates.name !== undefined) graphChange.name = userUpdates.name

    const response = withoutRecordColumns(updated)
    if (Object.keys(graphChange).length > 0) {
      const saved = await saveProfileSettingsToGraph(user.id, graphChange, generateShareToken)
      response.wishlist_link_enabled = saved.wishlist_link_enabled
      response.wishlist_share_token = saved.wishlist_share_token
      // Layouts and emails read users.name; the graph has committed, so this copy is best effort.
      if (graphChange.name !== undefined) await copyDisplayNameToPostgres(user.id, graphChange.name)
    }
    return NextResponse.json(await attachOwnerSharing(user.id, response))
  } catch (error) {
    console.error("Error updating settings:", error)
    return NextResponse.json({ error: "Failed to update settings" }, { status: 500 })
  }
}

/**
 * The wishlist link and token columns of `user_settings` are left behind in neo4j mode (the
 * `User` node is their record); drop them from a row so a stale copy never reaches a client.
 */
function withoutRecordColumns(settings: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  Object.keys(settings).forEach((key) => {
    if (getDataBackend() === "neo4j" && (key === "wishlist_link_enabled" || key === "wishlist_share_token")) return
    copy[key] = settings[key]
  })
  return copy
}

/**
 * Overlay the owner's sharing record (the graph in neo4j mode). With `strict` in neo4j mode a
 * failed read is an error: the settings row no longer carries these fields, so returning the row
 * alone would show the link as off. In neo4j mode callers pass a row without the stale link and
 * token columns (`withoutRecordColumns`); a PUT puts back what the graph statement saved.
 */
async function attachOwnerSharing(
  userId: string,
  settings: Record<string, unknown>,
  options: { strict?: boolean } = {}
) {
  if (!ownerSharingReadsFromRecord()) return settings
  const strict = options.strict === true && getDataBackend() === "neo4j"
  try {
    const service = createSupabaseServiceClient()
    const core = createSharingMutationCore(getBackendRpc(service))
    const result = await core.readOwnerSettings(userId)
    if (!result.ok) {
      if (strict) throw new Error("owner sharing record could not be read")
      return settings
    }
    return {
      ...settings,
      wishlist_link_enabled: result.data.wishlistLinkEnabled,
      wishlist_share_token: result.data.wishlistShareToken,
      public_bio: result.data.bio,
      profile_share_style: result.data.profileShareStyle,
      root_collection_visibility: result.data.root.collectionVisibility,
      root_share_financials: result.data.root.shareFinancials,
      root_wishlist_visibility: result.data.root.wishlistVisibility,
      sharing_revision: result.data.revision,
      wishlist_guest_visible_count: result.data.wishlistGuestVisibleCount,
      wishlist_guest_total_count: result.data.wishlistGuestTotalCount,
    }
  } catch (error) {
    if (strict) throw error
    return settings
  }
}
