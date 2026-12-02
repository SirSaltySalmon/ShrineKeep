"use client"

import { useEffect } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"

/**
 * Shown inside the dashboard layout (nav stays) when the page fails, for
 * example while the data store is unreachable, instead of an empty dashboard,
 * which would look like lost data. User-themed route, so named tokens only
 * (docs/DESIGN.md).
 */
export default function DashboardError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    // Server errors arrive with only a digest; the server already logged and reported them.
    console.error(error)
  }, [error])

  const digest =
    error instanceof Error && typeof (error as Error & { digest?: unknown }).digest === "string"
      ? (error as Error & { digest: string }).digest
      : undefined

  return (
    <main className="flex min-h-[60vh] items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md min-w-0 overflow-hidden">
        <CardHeader className="space-y-3 min-w-0">
          <CardTitle className="text-fluid-2xl font-bold text-center min-w-0">
            This page could not load
          </CardTitle>
          <CardDescription className="text-center min-w-0">
            Something went wrong while loading it. Your saved collection is not affected by this error. Try again
            in a moment.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 layout-shrink-visible text-center">
          <Button className="w-full" onClick={() => retry()}>
            Try again
          </Button>
          {digest ? <p className="text-fluid-sm text-muted-foreground min-w-0 break-all">Reference: {digest}</p> : null}
        </CardContent>
      </Card>
    </main>
  )
}
