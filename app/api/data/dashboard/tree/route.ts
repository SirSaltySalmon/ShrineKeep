import type { NextRequest } from "next/server"
import { serveDashboardRead } from "@/lib/data/dashboard/http"
import { boxTreeResponse } from "@/lib/dashboard/box-tree"

/** A hard stop, as for the other whole-collection reads. */
export const maxDuration = 30

/** A revision is the owner's `sharing_revision` as text: digits only. */
const REVISION = /^\d{1,20}$/

/**
 * GET ?have=<revision>: every box the user owns in one read, as `loadBoxTree`.
 * The dashboard derives every folder, count and breadcrumb from it.
 *
 * `{ tree: { revision, boxes } }`, or `{ unchanged: true }` when `have` is
 * still the owner's revision (nothing is read), or `{ tooLarge: true }` past
 * `BOX_TREE_MAX_BOXES` (the dashboard then reads folder by folder). A `have`
 * that is not a revision is ignored.
 */
export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("have")
  const have = raw && REVISION.test(raw) ? raw : null
  return serveDashboardRead("tree", async (data, userId) => boxTreeResponse(await data.loadBoxTree(userId, have)))
}
