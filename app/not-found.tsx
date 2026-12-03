import Link from "next/link"
import { Button } from "@/components/ui/button"
import { EmptyStateKeeper } from "@/components/empty-state"
import { NotFoundCode } from "@/components/not-found-code"
import { SiteLogo } from "@/components/site-logo"

export default function NotFound() {
  return (
    <div className="flex min-h-screen min-w-[360px] flex-col items-center justify-center bg-background px-4">
      <div className="w-full max-w-lg space-y-6 text-center">
        <div className="flex justify-center">
          <SiteLogo
            href="/landing"
            className="hover:opacity-90"
            iconClassName="h-10 w-10"
            textClassName="text-xl font-semibold"
          />
        </div>
        <div className="space-y-2">
          <EmptyStateKeeper />
          <h1 className="text-6xl font-bold tracking-tight text-foreground sm:text-7xl">404</h1>
        </div>
        <p className="text-lg text-muted-foreground">This page doesn&apos;t exist or has been moved.</p>

        <div className="sk-outline rounded-lg bg-light-muted p-4 text-left">
          <p className="mb-1 text-sm font-medium text-muted-foreground">Path / code from URL</p>
          <NotFoundCode />
        </div>

        <p className="text-sm text-muted-foreground">
          If you expected something else here, you can report this path to support so we can fix it.
        </p>

        <div className="flex flex-wrap justify-center gap-3 pt-2">
          <Button asChild>
            <Link href="/">Go home</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/landing">Landing</Link>
          </Button>
        </div>
      </div>
    </div>
  )
}
