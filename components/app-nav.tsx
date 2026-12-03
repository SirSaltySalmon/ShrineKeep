"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { Package, Heart, LogOut, Settings, Users } from "lucide-react"
import { createSupabaseClient } from "@/lib/supabase/client"
import { clearPersistedDashboard } from "@/lib/query/persist/clear"
import { Button } from "@/components/ui/button"
import { SiteLogo, SITE_LOGO_STROKE_MATCH_LUCIDE } from "@/components/site-logo"

interface AppNavProps {
  name: string | null
  sandbox?: boolean
}

export default function AppNav({ name, sandbox = false }: AppNavProps) {
  const router = useRouter()
  const queryClient = useQueryClient()

  const handleLogout = async () => {
    const supabase = createSupabaseClient()
    await supabase.auth.signOut()
    // Before the in-memory clear, so nothing removed by it is written back.
    void clearPersistedDashboard()
    queryClient.clear()
    router.push("/auth/login")
    router.refresh()
  }

  return (
    <nav className="sk-rule-b min-w-0">
      <div className="overflow-x-auto overflow-y-hidden">
        <div className="container mx-auto px-4 py-4 min-w-0">
          <div className="flex items-center justify-between gap-4 flex-nowrap min-w-0">
            <div className="flex items-center space-x-4 sm:space-x-6 flex-shrink-0 layout-shrink-visible">
              <SiteLogo
                href="/dashboard"
                className="hover:opacity-80 shrink-0"
                iconClassName="h-4 w-4"
                textClassName="text-fluid-sm"
                markStrokeWidth={SITE_LOGO_STROKE_MATCH_LUCIDE}
              />
              <Link
                href="/dashboard"
                className="text-fluid-sm hover:underline flex items-center space-x-1 whitespace-nowrap"
              >
                <Package className="h-4 w-4 shrink-0" />
                <span>Dashboard</span>
              </Link>
              <Link
                href="/wishlist"
                className="text-fluid-sm hover:underline flex items-center space-x-1 whitespace-nowrap"
              >
                <Heart className="h-4 w-4 shrink-0" />
                <span>Wishlist</span>
              </Link>
              <Link
                href="/social"
                className="text-fluid-sm hover:underline flex items-center space-x-1 whitespace-nowrap"
              >
                <Users className="h-4 w-4 shrink-0" />
                <span>Social</span>
              </Link>
              <Link
                href="/settings"
                className="text-fluid-sm hover:underline flex items-center space-x-1 whitespace-nowrap"
              >
                <Settings className="h-4 w-4 shrink-0" />
                <span>Settings</span>
              </Link>
            </div>
            <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0 min-w-0">
              {sandbox ? (
                <Link
                  href="/judge"
                  className="text-fluid-xs text-muted-foreground hover:text-foreground whitespace-nowrap truncate max-w-[160px] sm:max-w-none"
                >
                  Temporary account · 24h
                </Link>
              ) : null}
              {name && (
                <span className="text-fluid-sm text-muted-foreground whitespace-nowrap truncate max-w-[120px] sm:max-w-[200px]">
                  {name}
                </span>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={handleLogout}
                className="gap-1.5 text-fluid-sm text-muted-foreground hover:text-foreground whitespace-nowrap"
              >
                <LogOut className="h-4 w-4 shrink-0" />
                Log out
              </Button>
            </div>
          </div>
        </div>
      </div>
    </nav>
  )
}
