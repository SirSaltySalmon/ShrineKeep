"use client"

import { useSyncExternalStore } from "react"

const emptySubscribe = () => () => undefined

function getNotFoundPath() {
  return window.location.pathname + window.location.search || window.location.href || "(unknown path)"
}

export function NotFoundCode() {
  const code = useSyncExternalStore(emptySubscribe, getNotFoundPath, () => "")

  if (!code) {
    return (
      <code className="sk-outline block animate-pulse break-all rounded bg-background/80 px-3 py-2 font-mono text-sm text-foreground">
        …
      </code>
    )
  }

  return (
    <code className="sk-outline block break-all rounded bg-background/80 px-3 py-2 font-mono text-sm text-foreground">
      {code}
    </code>
  )
}
