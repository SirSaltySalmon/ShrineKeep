"use client"

import { Suspense, useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import { safePostLoginPath } from "@/lib/auth/safe-redirect"
import { createSupabaseClient } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import TurnstileWidget, { type TurnstileWidgetRef } from "@/components/turnstile-widget"
import { SiteLogoMark } from "@/components/site-logo"
import { clearPersistedDashboard } from "@/lib/query/persist/clear"

function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const nextPath = safePostLoginPath(searchParams.get("next"))
  const supabase = createSupabaseClient()
  const turnstileRef = useRef<TurnstileWidgetRef>(null)
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [captchaToken, setCaptchaToken] = useState<string | null>(null)

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)

    if (!captchaToken) {
      setError("Please complete the captcha verification.")
      setLoading(false)
      return
    }

    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
      options: {
        captchaToken,
      },
    })

    if (error) {
      setError(error.message)
      setCaptchaToken(null)
      turnstileRef.current?.reset()
      setLoading(false)
    } else {
      router.push(nextPath)
      router.refresh()
    }
  }

  const handleGoogleLogin = async () => {
    setLoading(true)
    setError(null)

    const callback = new URL(`${window.location.origin}/auth/callback`)
    callback.searchParams.set("next", nextPath)

    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: callback.toString(),
      },
    })

    if (error) {
      const msg =
        error.message?.toLowerCase().includes("provider is not enabled")
          ? "Google sign-in is not enabled for this app. Enable it in Supabase: Authentication → Providers → Google. See SETUP.md for steps."
          : error.message
      setError(msg)
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800 p-4">
      <Card className="w-full max-w-md min-w-0 overflow-hidden">
        <CardHeader className="space-y-1 min-w-0">
          <CardTitle className="text-fluid-2xl font-bold text-center min-w-0 flex flex-wrap items-center justify-center gap-2 sm:gap-3">
            <SiteLogoMark className="h-9 w-9 sm:h-10 sm:w-10 text-foreground shrink-0" />
            <span className="min-w-0 text-center leading-tight">Welcome to ShrineKeep</span>
          </CardTitle>
          <CardDescription className="text-center min-w-0">
            Sign in to your account to continue
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 layout-shrink-visible">
          <form onSubmit={handleEmailLogin} className="space-y-4 layout-shrink-visible">
            <div className="space-y-2 min-w-0">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2 min-w-0">
              <div className="flex items-center justify-between">
                <Label htmlFor="password">Password</Label>
                <Link
                  href="/auth/forgot-password"
                  className="text-fluid-xs text-primary hover:underline"
                >
                  Forgot password?
                </Link>
              </div>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2 min-w-0">
              <TurnstileWidget ref={turnstileRef} onSuccess={setCaptchaToken} />
            </div>
            {error && (
              <div className="space-y-1 form-error-message">
                <p>{error}</p>
                {error !== "Please complete the captcha verification." && (
                  <p className="text-muted-foreground text-fluid-xs">
                    Complete the captcha again to try another password.
                  </p>
                )}
              </div>
            )}
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? "Signing in..." : "Sign In"}
            </Button>
          </form>
          <p className="text-fluid-xs text-center text-muted-foreground">
            By signing in, you agree to our{" "}
            <Link href="/legal/terms" className="underline underline-offset-2 hover:no-underline">
              Terms and Conditions
            </Link>{" "}
            and{" "}
            <Link href="/legal/privacy" className="underline underline-offset-2 hover:no-underline">
              Privacy Policy
            </Link>
            .
          </p>
          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t" />
            </div>
            <div className="relative flex justify-center text-fluid-xs uppercase">
              <span className="bg-card px-2 text-muted-foreground">Or continue with</span>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={handleGoogleLogin}
            disabled={loading}
          >
            <svg className="mr-2 h-4 w-4" viewBox="0 0 24 24">
              <path
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                fill="#4285F4"
              />
              <path
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                fill="#34A853"
              />
              <path
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                fill="#FBBC05"
              />
              <path
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                fill="#EA4335"
              />
            </svg>
            Google
          </Button>
        </CardContent>
        <CardFooter className="flex flex-col space-y-2 min-w-0 overflow-hidden">
          <div className="text-fluid-sm text-center text-muted-foreground min-w-0">
            Don&apos;t have an account?{" "}
            <Link href="/auth/signup" className="text-primary hover:underline">
              Sign up
            </Link>
          </div>
        </CardFooter>
      </Card>
    </div>
  )
}

/**
 * Forgets the previous session's cached data, in memory and in browser storage. Reaching
 * the login page means no one is signed in here: a sandbox that expired on the server, or
 * a session lost without a sign-out click, left both behind, and the next account to sign
 * in must not see them.
 */
function ForgetPreviousSession() {
  const queryClient = useQueryClient()
  useEffect(() => {
    void clearPersistedDashboard()
    queryClient.clear()
  }, [queryClient])
  return null
}

export default function LoginPage() {
  return (
    <>
      <ForgetPreviousSession />
      <Suspense
        fallback={
          <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 p-4 dark:from-gray-900 dark:to-gray-800">
            <Card className="w-full max-w-md">
              <CardHeader>
                <CardTitle className="text-center">Loading…</CardTitle>
              </CardHeader>
            </Card>
          </div>
        }
      >
        <LoginForm />
      </Suspense>
    </>
  )
}
