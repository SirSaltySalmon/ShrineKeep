"use client"

import { useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { clearPersistedDashboard } from "@/lib/query/persist/clear"

/** Drops what this browser still holds of the removed account: the in-memory cache and the copy kept across reloads. */
export default function ForgetRemovedAccount() {
  const queryClient = useQueryClient()
  useEffect(() => {
    void clearPersistedDashboard()
    queryClient.clear()
  }, [queryClient])
  return null
}
