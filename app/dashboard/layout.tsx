import { redirect } from "next/navigation"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { redirectIfSandboxRowExpired } from "@/lib/judge/redirect-if-expired"
import { publicNickname } from "@/lib/sharing/identity"
import AppNav from "@/components/app-nav"
import { CopiedItemProvider } from "@/lib/copied-item-context"
import DashboardCachePersister from "@/components/dashboard-cache-persister"

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const supabase = await createSupabaseServerClient()
  const {
    data: { user: authUser },
  } = await supabase.auth.getUser()

  if (!authUser) {
    redirect("/auth/login")
  }

  const { data: user } = await supabase
    .from("users")
    .select("name, is_sandbox, sandbox_expires_at")
    .eq("id", authUser.id)
    .single()

  redirectIfSandboxRowExpired(user)

  const displayName = publicNickname(authUser.id, user?.name ?? null)

  return (
    <div className="min-h-screen bg-background">
      {/* First, so the kept cache is restored before the dashboard's queries start. */}
      <DashboardCachePersister userId={authUser.id} />
      <AppNav name={displayName} sandbox={user?.is_sandbox === true} />
      <CopiedItemProvider>{children}</CopiedItemProvider>
    </div>
  )
}
