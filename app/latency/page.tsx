"use client"

import { useState } from "react"
import type { SupabaseClient } from "@supabase/supabase-js"
import { Button } from "@/components/ui/button"
import { createSupabaseDashboard } from "@/lib/data/dashboard/supabase"
import { createSupabaseClient } from "@/lib/supabase/client"

/**
 * EXPERIMENT ONLY (branch experiment/neo4j). Measures, from this browser, how
 * long a dashboard folder load takes on each path: straight to Supabase as the
 * app does today, and through the server to Neo4j as the ported routes do.
 * Shows timings only.
 */
const ROUNDS = 10
const OPS = ["boxes", "items", "tags"] as const

interface Summary {
  p50: number
  p95: number
}

interface Results {
  region?: string
  browserToSupabase?: Summary
  browserToServerToNeo4j?: Summary & { serverAuthMs: number; serverStoreMs: number }
  browserToServerToSupabase?: Summary & { serverAuthMs: number; serverStoreMs: number }
  serverOnly?: unknown
}

function summarize(samples: number[]): Summary {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 10) / 10
  return { p50: at(0.5), p95: at(0.95) }
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b)
  return Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10
}

async function viaServer(backend: "neo4j" | "supabase"): Promise<Summary & { serverAuthMs: number; serverStoreMs: number; region: string }> {
  const totals: number[] = []
  const auth: number[] = []
  const store: number[] = []
  let region = ""
  for (let round = 0; round < ROUNDS + 2; round++) {
    const started = performance.now()
    // A ported folder load is three route calls in parallel, as the dashboard hook issues them.
    const bodies = await Promise.all(
      OPS.map(async (op) => {
        const response = await fetch(`/api/data/latency?run=${backend}&op=${op}`, { cache: "no-store" })
        if (!response.ok) throw new Error(`${backend} ${op}: HTTP ${response.status}`)
        return (await response.json()) as { region: string; authMs: number; storeMs: number }
      })
    )
    const elapsed = performance.now() - started
    if (round < 2) continue
    totals.push(elapsed)
    region = bodies[0].region
    auth.push(Math.max(...bodies.map((body) => body.authMs)))
    store.push(Math.max(...bodies.map((body) => body.storeMs)))
  }
  return { ...summarize(totals), serverAuthMs: median(auth), serverStoreMs: median(store), region }
}

export default function LatencyPage() {
  const [status, setStatus] = useState("Not run yet.")
  const [results, setResults] = useState<Results | null>(null)
  const [running, setRunning] = useState(false)

  async function run() {
    setRunning(true)
    setResults(null)
    try {
      const supabase = createSupabaseClient()
      const {
        data: { user },
      } = await supabase.auth.getUser()
      if (!user) {
        setStatus("Sign in on this site first, then come back to this page.")
        return
      }
      const next: Results = {}

      setStatus("1 of 4: browser to Supabase, as the app reads today")
      const direct = createSupabaseDashboard(supabase as unknown as SupabaseClient)
      const directSamples: number[] = []
      for (let round = 0; round < ROUNDS + 2; round++) {
        const started = performance.now()
        await Promise.all([
          direct.listFolderBoxes(user.id, null),
          direct.listFolderItems(user.id, null, ""),
          direct.listTags(user.id),
        ])
        if (round >= 2) directSamples.push(performance.now() - started)
      }
      next.browserToSupabase = summarize(directSamples)

      setStatus("2 of 4: browser to server to Neo4j, as the ported routes read")
      const graph = await viaServer("neo4j")
      next.region = graph.region
      next.browserToServerToNeo4j = graph

      setStatus("3 of 4: browser to server to Supabase")
      next.browserToServerToSupabase = await viaServer("supabase")

      setStatus("4 of 4: server to each store, without the browser")
      const probe = await fetch("/api/data/latency?run=probe&n=15", { cache: "no-store" })
      if (!probe.ok) throw new Error(`probe: HTTP ${probe.status}`)
      next.serverOnly = await probe.json()

      setResults(next)
      setStatus("Done. Copy the box below and send it back.")
    } catch (error) {
      setStatus(`Failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setRunning(false)
    }
  }

  return (
    <main className="mx-auto max-w-2xl space-y-4 bg-background p-6 text-foreground">
      <h1 className="text-xl font-semibold">Latency check (experiment)</h1>
      <p className="text-sm text-muted-foreground">
        Times a dashboard folder load for your own account on each path. It reads your collection and shows timings
        only. Takes about half a minute.
      </p>
      <Button onClick={run} disabled={running}>
        {running ? "Running…" : "Run the check"}
      </Button>
      <p className="text-sm">{status}</p>
      {results ? (
        <textarea
          readOnly
          className="h-80 w-full rounded-md border border-border bg-background p-3 font-mono text-xs text-foreground"
          value={JSON.stringify(results, null, 2)}
        />
      ) : null}
    </main>
  )
}
