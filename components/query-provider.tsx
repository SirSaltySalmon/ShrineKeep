"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState } from "react"
import { applyCollectionQueryDefaults } from "@/lib/dashboard/query-defaults"

export default function QueryProvider({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: 60_000,
          gcTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    })
    // The collection's own keys are kept longer and refreshed on focus (lib/dashboard/query-defaults.ts).
    applyCollectionQueryDefaults(client)
    return client
  })

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}
