import type { NextRequest } from "next/server"
import { badRequest, isUuid, serveDashboardRead } from "@/lib/data/dashboard/http"

/** GET ?box=<box id>: the breadcrumb chain, root first, from one traversal. */
export async function GET(request: NextRequest) {
  const box = request.nextUrl.searchParams.get("box")
  if (!isUuid(box)) return badRequest("Invalid box")
  return serveDashboardRead("path", (data, userId) => data.getBoxPath(userId, box))
}
