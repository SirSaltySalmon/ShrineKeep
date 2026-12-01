import { redirect } from "next/navigation"
import { headers } from "next/headers"
import { getRequestSession } from "@/lib/supabase/session"
import { redirectIfSandboxRowExpired } from "@/lib/judge/redirect-if-expired"
import { redirectIfAccountGone } from "@/lib/auth/account-gone"
import { publicNickname } from "@/lib/sharing/identity"
import AppNav from "@/components/app-nav"
import { CopiedItemProvider } from "@/lib/copied-item-context"

export default async function WishlistLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Check if we're on a public wishlist route ([token])
  // Proxy sets x-pathname header for us to access
  const headersList = await headers()
  const pathname = headersList.get("x-pathname") || ""
  
  // Check if pathname matches /wishlist/[token] pattern (has a segment after /wishlist/)
  const isPublicWishlistRoute = pathname.startsWith("/wishlist/") && 
    pathname !== "/wishlist" &&
    pathname.split("/").filter(Boolean).length === 2 // /wishlist/[token] = 2 segments

  // Skip authentication check for public wishlist routes
  if (isPublicWishlistRoute) {
    // Public route - no auth required, no AppNav
    return <CopiedItemProvider>{children}</CopiedItemProvider>
  }

  // Authenticated route - require auth and show AppNav
  const { supabase, user: authUser } = await getRequestSession()

  if (!authUser) {
    redirect("/auth/login")
  }

  const { data: user, error: userError } = await supabase
    .from("users")
    .select("name, is_sandbox, sandbox_expires_at")
    .eq("id", authUser.id)
    .single()

  // A session whose account was deleted: remove it instead of rendering an empty page.
  redirectIfAccountGone(user, userError)
  redirectIfSandboxRowExpired(user)

  const displayName = publicNickname(authUser.id, user?.name ?? null)

  return (
    <div className="min-h-screen bg-background">
      <AppNav name={displayName} sandbox={user?.is_sandbox === true} />
      <CopiedItemProvider>{children}</CopiedItemProvider>
    </div>
  )
}
