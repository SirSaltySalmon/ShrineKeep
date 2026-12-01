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
 * Shows timings only. Works without signing in on a preview deployment.
 */
const ROUNDS = 10
const OPS = ["boxes", "items", "tags"] as const

interface Summary {
  p50: number
  p95: number
}

type ServerPath = Summary & { serverAuthMs: number; serverStoreMs: number }

interface Results {
  region?: string
  /** Whose dashboard the server read: the signed-in user's, or the preview's sample account. */
  serverIdentity?: string
  browserToSupabase?: Summary & { how: string }
  browserToServerToNeo4j?: ServerPath
  browserToServerToSupabase?: ServerPath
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

async function viaServer(backend: "neo4j" | "supabase"): Promise<ServerPath & { region: string; identity: string }> {
  const totals: number[] = []
  const auth: number[] = []
  const store: number[] = []
  let region = ""
  let identity = ""
  for (let round = 0; round < ROUNDS + 2; round++) {
    const started = performance.now()
    // A ported folder load is three route calls in parallel, as the dashboard hook issues them.
    const bodies = await Promise.all(
      OPS.map(async (op) => {
        const response = await fetch(`/api/data/latency?run=${backend}&op=${op}`, { cache: "no-store" })
        if (!response.ok) throw new Error(`${backend} ${op}: HTTP ${response.status}`)
        return (await response.json()) as { region: string; identity: string; authMs: number; storeMs: number }
      })
    )
    const elapsed = performance.now() - started
    if (round < 2) continue
    totals.push(elapsed)
    region = bodies[0].region
    identity = bodies[0].identity
    auth.push(Math.max(...bodies.map((body) => body.authMs)))
    store.push(Math.max(...bodies.map((body) => body.storeMs)))
  }
  return { ...summarize(totals), serverAuthMs: median(auth), serverStoreMs: median(store), region, identity }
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
      const next: Results = {}

      setStatus("1 of 4: browser to Supabase, as the app reads today")
      const directSamples: number[] = []
      const direct = createSupabaseDashboard(supabase as unknown as SupabaseClient)
      for (let round = 0; round < ROUNDS + 2; round++) {
        const started = performance.now()
        if (user) {
          await Promise.all([
            direct.listFolderBoxes(user.id, null),
            direct.listFolderItems(user.id, null, ""),
            direct.listTags(user.id),
          ])
        } else {
          // Not signed in: the same three requests in parallel, which RLS answers with no rows.
          // The network path and the round trips are the ones a signed-in folder load pays.
          await Promise.all([
            supabase.from("boxes").select("id").limit(1),
            supabase.from("items").select("id").limit(1),
            supabase.from("tags").select("id").limit(1),
          ])
        }
        if (round >= 2) directSamples.push(performance.now() - started)
      }
      next.browserToSupabase = {
        ...summarize(directSamples),
        how: user ? "signed in: the real folder queries" : "not signed in: same three round trips, empty answers",
      }

      setStatus("2 of 4: browser to server to Neo4j, as the ported routes read")
      const graph = await viaServer("neo4j")
      next.region = graph.region
      next.serverIdentity = graph.identity
      next.browserToServerToNeo4j = {
        p50: graph.p50,
        p95: graph.p95,
        serverAuthMs: graph.serverAuthMs,
        serverStoreMs: graph.serverStoreMs,
      }

      setStatus("3 of 4: browser to server to Supabase")
      const viaSupabase = await viaServer("supabase")
      next.browserToServerToSupabase = {
        p50: viaSupabase.p50,
        p95: viaSupabase.p95,
        serverAuthMs: viaSupabase.serverAuthMs,
        serverStoreMs: viaSupabase.serverStoreMs,
      }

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
        Times a dashboard folder load on each path and shows timings only. No sign-in needed on a preview. Takes about
        half a minute.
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
