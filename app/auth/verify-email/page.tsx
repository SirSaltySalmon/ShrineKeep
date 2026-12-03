import { Suspense } from "react"
import VerifyEmailContent from "./verify-email-content"

function VerifyEmailFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 p-4 dark:from-gray-900 dark:to-gray-800">
      <div className="w-full max-w-md animate-pulse rounded-lg border bg-card p-8">
        <div className="mx-auto mb-4 h-8 w-3/4 rounded bg-muted" />
        <div className="mb-6 h-4 w-full rounded bg-muted" />
        <div className="mb-4 h-10 w-full rounded bg-muted" />
        <div className="h-10 w-full rounded bg-muted" />
      </div>
    </div>
  )
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<VerifyEmailFallback />}>
      <VerifyEmailContent />
    </Suspense>
  )
}
