import type { NextRequest } from "next/server"
import { badRequest, isUuid, serveDashboardRead } from "@/lib/data/dashboard/http"

/** GET ?box=<box id> (omit for the root) &q=<search>: the folder's owned items with photos and tags. */
export async function GET(request: NextRequest) {
  const box = request.nextUrl.searchParams.get("box")
  if (box !== null && !isUuid(box)) return badRequest("Invalid box")
  const search = (request.nextUrl.searchParams.get("q") ?? "").trim()
  return serveDashboardRead("items", (data, userId) => data.listFolderItems(userId, box, search))
}
