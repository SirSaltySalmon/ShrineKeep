import { createSupabaseServerClient } from "@/lib/supabase/server"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getBackendRpc } from "@/lib/data/rpc"
import { getDataBackend } from "@/lib/data/backend"
import { ownerSharingReadsFromRecord } from "@/lib/data/account"
import { createSharingMutationCore } from "@/lib/sharing/server/mutation-core"
import { normalizeStoredTheme } from "@/lib/theme-colors"
import SettingsClient from "./settings-client"

export default async function SettingsPage() {
  const supabase = await createSupabaseServerClient()
  const {
    data: { user: authUser },
  } = await supabase.auth.getUser()

  if (!authUser) {
    return null // Layout will handle redirect
  }

  const [settingsResult, profileResult] = await Promise.all([
    supabase
      .from("user_settings")
      .select("*")
      .eq("user_id", authUser.id)
      .single(),
    supabase
      .from("users")
      .select("name, username, avatar_url")
      .eq("id", authUser.id)
      .single(),
  ])

  let settings = settingsResult.data
  if (settings) {
    settings = {
      ...settings,
      color_scheme: normalizeStoredTheme(settings.color_scheme, settings.border_radius),
    }
  }
  const profile = profileResult.data
  const provider =
    (authUser.app_metadata?.provider as string) ??
    authUser.identities?.[0]?.provider ??
    "email"
  const isEmailProvider = provider === "email"
  const providerAvatarUrl = (authUser.user_metadata?.avatar_url as string) || null
  const avatarUrl = profile?.avatar_url ?? providerAvatarUrl ?? null

  let displayName: string = profile?.name ?? ""
  const graphOwnsProfile = getDataBackend() === "neo4j"
  if (graphOwnsProfile) {
    // The User node is the record for these fields; the settings row's copies are left behind.
    const now = new Date().toISOString()
    settings = {
      ...(settings ?? { user_id: authUser.id, wishlist_apply_colors: false, created_at: now, updated_at: now }),
      wishlist_link_enabled: false,
      wishlist_share_token: null,
    }
  }

  if (settings && ownerSharingReadsFromRecord()) {
    try {
      const service = createSupabaseServiceClient()
      const core = createSharingMutationCore(getBackendRpc(service))
      const sharing = await core.readOwnerSettings(authUser.id)
      if (sharing.ok) {
        if (graphOwnsProfile) displayName = sharing.data.nickname ?? ""
        settings = {
          ...settings,
          public_bio: sharing.data.bio,
          profile_share_style: sharing.data.profileShareStyle,
          root_collection_visibility: sharing.data.root.collectionVisibility,
          root_share_financials: sharing.data.root.shareFinancials,
          root_wishlist_visibility: sharing.data.root.wishlistVisibility,
          wishlist_link_enabled: sharing.data.wishlistLinkEnabled,
          wishlist_share_token: sharing.data.wishlistShareToken,
          sharing_revision: sharing.data.revision,
          wishlist_guest_visible_count: sharing.data.wishlistGuestVisibleCount,
          wishlist_guest_total_count: sharing.data.wishlistGuestTotalCount,
        }
      }
    } catch {
      // Settings still render; public fields stay unset until the client save path.
    }
  }

  return (
    <SettingsClient
      initialSettings={settings}
      initialProfile={{
        displayName,
        email: authUser.email ?? "",
        isEmailProvider,
        avatarUrl,
        userId: authUser.id,
      }}
    />
  )
}
