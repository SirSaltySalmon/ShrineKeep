"use client"

import { useState, useMemo } from "react"
import { useSearchParams } from "next/navigation"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import Link from "next/link"
import type { AuthEmailResponse } from "@/lib/auth-utils"
import { SiteLogo } from "@/components/site-logo"

export default function VerifyEmailContent() {
  const searchParams = useSearchParams()
  const emailFromUrl = useMemo(() => (typeof window !== "undefined" ? searchParams.get("email") : null), [searchParams])
  const [resendLoading, setResendLoading] = useState(false)
  const [resendResult, setResendResult] = useState<AuthEmailResponse | null>(null)

  const handleResend = async () => {
    setResendLoading(true)
    setResendResult(null)
    try {
      const res = await fetch("/auth/resend-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(emailFromUrl ? { email: emailFromUrl } : {}),
      })
      const data: AuthEmailResponse = await res.json()
      setResendResult(data)
    } catch {
      setResendResult({ ok: false, code: "failed", message: "Could not resend. Try again." })
    } finally {
      setResendLoading(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 p-4 dark:from-gray-900 dark:to-gray-800">
      <Card className="w-full min-w-0 max-w-md overflow-hidden">
        <CardHeader className="min-w-0 space-y-3">
          <SiteLogo
            href="/landing"
            className="w-full justify-center hover:opacity-90"
            iconClassName="h-9 w-9"
            textClassName="text-fluid-xl font-semibold"
          />
          <CardTitle className="text-fluid-2xl min-w-0 text-center font-bold">Verify Your Email</CardTitle>
          <CardDescription className="min-w-0 text-center">
            Please check your email for a verification link, then click below to log in again.
          </CardDescription>
        </CardHeader>
        <CardContent className="layout-shrink-visible space-y-4 text-center">
          <Button asChild className="w-full">
            <Link href="/auth/login">Sign In</Link>
          </Button>
          <div className="space-y-2">
            <p className="text-fluid-sm min-w-0 text-muted-foreground">Didn&apos;t receive the email?</p>
            <Button type="button" variant="outline" className="w-full" onClick={handleResend} disabled={resendLoading}>
              {resendLoading ? "Sending…" : "Resend verification email"}
            </Button>
            {resendResult && !resendResult.ok && (
              <p
                className={`text-fluid-sm min-w-0 break-words ${
                  resendResult.code === "rate_limited" ? "text-amber-600 dark:text-amber-400" : "text-destructive"
                }`}
              >
                {resendResult.message}
              </p>
            )}
            {resendResult?.ok && (
              <p className="text-fluid-sm min-w-0 text-green-600 dark:text-green-400">
                Verification email sent. Check your inbox.
              </p>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
