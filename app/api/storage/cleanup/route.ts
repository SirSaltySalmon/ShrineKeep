import { requireMutableUser } from "@/lib/judge/require-mutable-user"
import { createSupabaseServiceClient } from "@/lib/supabase/service"
import { getDataBackend, graphMayDeleteStorage } from "@/lib/data/backend"
import { ensureGraphUser } from "@/lib/graph/ensure-user"
import { graphReferencedAssetIds } from "@/lib/data/rpc/neo4j/media_gc_graph"
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Discard unsaved uploads by asset id. Paths are accepted only to look up the
 * matching owned asset; the server never deletes Storage objects here.
 *
 * neo4j mode: discarding queues the asset for GC whenever Postgres holds no
 * reference, and in neo4j mode the photos that reference it live in the graph.
 * Without `GRAPH_OWNS_STORAGE` this is a no-op that says so; with it, assets a
 * graph photo or user still references are skipped.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireMutableUser()
    if (!session.ok) return session.response

    const neo4j = getDataBackend() === "neo4j"
    if (neo4j && !graphMayDeleteStorage()) {
      return NextResponse.json({ success: true, discarded: 0, skipped: "graph_does_not_own_storage" })
    }

    const body = await request.json() as { asset_ids?: unknown; storage_paths?: unknown }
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

    let discard = Array.from(ids)
    if (neo4j) {
      // Every neo4j-mode request makes sure the acting user has a graph node first (docs/neo4j-graph-model.md, rule 8).
      await ensureGraphUser(session.user.id)
      const referenced = await graphReferencedAssetIds(discard)
      discard = discard.filter((id) => !referenced.has(id.toLowerCase()))
    }

    for (const assetId of discard) {
      await service.rpc("media_discard_upload", {
        p_owner_id: session.user.id,
        p_asset_id: assetId,
      })
    }

    return NextResponse.json(
      neo4j ? { success: true, discarded: discard.length, referenced: ids.size - discard.length } : { success: true, discarded: ids.size }
    )
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to cleanup storage"
    console.error("Error cleaning up storage:", message, error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
