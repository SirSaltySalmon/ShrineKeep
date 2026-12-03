"use client"

import Link from "next/link"
import { Package } from "lucide-react"
import AppNav from "@/components/app-nav"
import { Button } from "@/components/ui/button"
import { SiteLogo, SITE_LOGO_STROKE_MATCH_LUCIDE } from "@/components/site-logo"

interface PublicNavProps {
  viewerName: string | null
  sandbox: boolean
  loginHref: string
}

/** Navigation represents the viewer. Guests never see the profile owner's name as the signed-in account. */
export function PublicNav({ viewerName, sandbox, loginHref }: PublicNavProps) {
  if (viewerName) {
    return <AppNav name={viewerName} sandbox={sandbox} />
  }

  return (
    <nav className="sk-rule-b min-w-0">
      <div className="overflow-x-auto overflow-y-hidden">
        <div className="container mx-auto min-w-0 px-4 py-4">
          <div className="flex min-w-0 flex-nowrap items-center justify-between gap-4">
            <div className="layout-shrink-visible flex flex-shrink-0 items-center space-x-4 sm:space-x-6">
              <SiteLogo
                href="/landing"
                className="shrink-0 hover:opacity-80"
                iconClassName="h-4 w-4"
                textClassName="text-fluid-sm"
                markStrokeWidth={SITE_LOGO_STROKE_MATCH_LUCIDE}
              />
              <Link
                href="/dashboard"
                className="text-fluid-sm flex items-center space-x-1 whitespace-nowrap hover:underline"
              >
                <Package className="h-4 w-4 shrink-0" />
                <span>Dashboard</span>
              </Link>
            </div>
            <Button asChild size="sm" variant="outline">
              <Link href={loginHref}>Sign in</Link>
            </Button>
          </div>
        </div>
      </div>
    </nav>
  )
}
