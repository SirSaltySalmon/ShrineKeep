import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { getBackendRpc } from "@/lib/data/rpc"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Discard unsaved uploads by asset id. Paths are accepted only to look up the
 * matching owned asset; the server never deletes Storage objects here.
 *
 * neo4j mode: `media_discard_upload` is answered by its graph handler
 * (`lib/data/rpc/neo4j/media_discard_upload.ts`), which queues nothing without
 * `GRAPH_OWNS_STORAGE` and skips an asset a graph photo still references.
 * Without the flag the route answers before reading anything, and says so.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response

    const neo4j = getDataBackend() === "neo4j"
    if (neo4j && !graphMayDeleteStorage()) {
      return NextResponse.json({ success: true, discarded: 0, skipped: "graph_does_not_own_storage" })
    }

    const body = (await request.json()) as { asset_ids?: unknown; storage_paths?: unknown }
    const assetIds = Array.isArray(body.asset_ids)
      ? body.asset_ids.filter((value): value is string => typeof value === "string")
      : []
    const storagePaths = Array.isArray(body.storage_paths)
      ? body.storage_paths.filter((value): value is string => typeof value === "string")
      : []

    const service = createSupabaseServiceClient()
    const ids = new Set(neo4j ? assetIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()) : assetIds)
    if (storagePaths.length > 0) {
      const owned = storagePaths.filter((path) => path.split("/")[0] === session.user.id)
      if (owned.length > 0) {
        const { data } = await service
          .from("media_assets")
          .select("id")
          .eq("owner_id", session.user.id)
          .in("object_path", owned)
        for (const row of data ?? []) ids.add(row.id)
      }
    }

    if (ids.size === 0) {
      return NextResponse.json({ error: "No valid uploads provided" }, { status: 400 })
    }

    if (!neo4j) {
      for (const assetId of Array.from(ids)) {
        await service.rpc("media_discard_upload", {
          p_owner_id: session.user.id,
          p_asset_id: assetId,
        })
      }
      return NextResponse.json({ success: true, discarded: ids.size })
    }

    // Every neo4j-mode request makes sure the acting user has a graph node first (docs/neo4j-graph-model.md, rule 8).
    await ensureGraphUser(session.user.id)
    const rpc = getBackendRpc(service)
    let discarded = 0
    let referenced = 0
    for (const assetId of Array.from(ids)) {
      const { data, error } = await rpc("media_discard_upload", {
        p_owner_id: session.user.id,
        p_asset_id: assetId,
      })
      // As in supabase mode, one failed discard does not stop the rest; the daily reconcile queues it later.
      if (error) console.error("Error discarding upload:", error)
      else {
        const envelope = data as { ok?: unknown; data?: { discarded?: unknown } } | null
        if (envelope?.ok === true && envelope.data?.discarded === true) discarded++
        else if (envelope?.ok === true) referenced++
      }
    }
    // `referenced`: kept because something still uses it (or the graph does not own storage yet).
    return NextResponse.json({ success: true, discarded, referenced })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to cleanup storage"
    console.error("Error cleaning up storage:", message, error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
