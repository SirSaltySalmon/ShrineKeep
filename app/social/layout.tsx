import { notFound, redirect } from "next/navigation"
import { getRequestSession } from "@/lib/supabase/session"
import { redirectIfSandboxRowExpired } from "@/lib/judge/redirect-if-expired"
import { redirectIfAccountGone } from "@/lib/auth/account-gone"
import { publicNickname } from "@/lib/sharing/identity"
import AppNav from "@/components/app-nav"

export default async function SocialLayout({
  children,
}: {
  children: React.ReactNode
}) {
  if (process.env.SOCIAL_MUTATIONS_ENABLED !== "true") {
    notFound()
  }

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
      {children}
    </div>
  )
}
