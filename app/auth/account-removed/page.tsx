import type { Metadata } from "next"
import Link from "next/link"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { SiteLogo } from "@/components/site-logo"
import ForgetRemovedAccount from "./forget-removed-account"

export const metadata: Metadata = {
  title: "Account removed",
  robots: { index: false },
}

/**
 * Where a browser lands after `/api/auth/session/end` removed the session of
 * an account that no longer exists. Same shell as the other `/auth` pages, so
 * it uses the built-in defaults, never a user's theme.
 */
export default function AccountRemovedPage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 p-4 dark:from-gray-900 dark:to-gray-800">
      <ForgetRemovedAccount />
      <Card className="w-full min-w-0 max-w-md overflow-hidden">
        <CardHeader className="min-w-0 space-y-3">
          <SiteLogo
            href="/landing"
            className="w-full justify-center hover:opacity-90"
            iconClassName="h-9 w-9"
            textClassName="text-fluid-xl font-semibold"
          />
          <CardTitle className="text-fluid-2xl min-w-0 text-center font-bold">Account removed</CardTitle>
          <CardDescription className="min-w-0 text-center">
            This account no longer exists, so you have been signed out. Its collection and wishlist were deleted with
            it.
          </CardDescription>
        </CardHeader>
        <CardContent className="layout-shrink-visible space-y-4 text-center">
          <Button asChild className="w-full">
            <Link href="/landing">Back to ShrineKeep</Link>
          </Button>
          <div className="space-y-2">
            <p className="text-fluid-sm min-w-0 text-muted-foreground">Have another account?</p>
            <Button asChild variant="outline" className="w-full">
              <Link href="/auth/login">Sign In</Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
