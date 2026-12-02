import { redirect } from "next/navigation"
import { getRequestSession } from "@/lib/supabase/session"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getBackendRpc } from "@/lib/data/rpc"
import { getDataBackend } from "@/lib/data/backend"
import { ownerSharingReadsFromRecord } from "@/lib/data/account"
import { createSharingMutationCore } from "@/lib/sharing/server/mutation-core"
import { PRIVATE_SHARING_DEFAULTS } from "@/lib/sharing/contracts"
import WishlistClient from "./wishlist-client"

export default async function WishlistPage() {
  const { supabase, user } = await getRequestSession()

  if (!user) {
    redirect("/auth/login")
  }

  const { data: settings } = await supabase
    .from("user_settings")
    .select("*")
    .eq("user_id", user.id)
    .maybeSingle()

  // In neo4j mode the User node is the record for these fields and the settings row's copies are
  // left behind, so they are never used as a fallback there.
  const legacy = getDataBackend() === "neo4j" ? null : settings
  let sharing = {
    wishlistLinkEnabled: Boolean(legacy?.wishlist_link_enabled),
    wishlistShareToken: (legacy?.wishlist_share_token ?? null) as string | null,
    revision: "0",
    nickname: null as string | null,
    bio: "",
    profileShareStyle: Boolean(legacy?.profile_share_style),
    root: {
      collectionVisibility: legacy?.root_collection_visibility ?? PRIVATE_SHARING_DEFAULTS.collectionVisibility,
      shareFinancials: Boolean(legacy?.root_share_financials),
      wishlistVisibility: legacy?.root_wishlist_visibility ?? PRIVATE_SHARING_DEFAULTS.wishlistVisibility,
    },
    visibleCount: 0,
    totalCount: 0,
  }

  if (ownerSharingReadsFromRecord()) {
    try {
      const service = createSupabaseServiceClient()
      const core = createSharingMutationCore(getBackendRpc(service))
      const result = await core.readOwnerSettings(user.id)
      if (result.ok) {
        sharing = {
          wishlistLinkEnabled: result.data.wishlistLinkEnabled,
          wishlistShareToken: result.data.wishlistShareToken,
          revision: result.data.revision,
          nickname: result.data.nickname,
          bio: result.data.bio,
          profileShareStyle: result.data.profileShareStyle,
          root: result.data.root,
          visibleCount: result.data.wishlistGuestVisibleCount,
          totalCount: result.data.wishlistGuestTotalCount,
        }
      }
    } catch {
      // Fall back to the settings row (supabase mode) or private defaults (neo4j mode).
    }
  }

  return (
    <WishlistClient
      aiWidgetVisible={settings?.ai_widget_visible ?? true}
      userId={user.id}
      initialWishlistLinkEnabled={sharing.wishlistLinkEnabled}
      initialWishlistShareToken={sharing.wishlistShareToken}
      initialWishlistApplyColors={settings?.wishlist_apply_colors ?? false}
      initialRoot={sharing.root}
      initialNickname={sharing.nickname}
      initialBio={sharing.bio}
      initialProfileShareStyle={sharing.profileShareStyle}
      initialSharingRevision={sharing.revision}
      initialVisibleCount={sharing.visibleCount}
      initialTotalCount={sharing.totalCount}
    />
  )
}
