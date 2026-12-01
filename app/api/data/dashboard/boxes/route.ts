import type { NextRequest } from "next/server"
import { badRequest, isUuid, serveDashboardRead } from "@/lib/data/dashboard/http"

/** GET ?parent=<box id> (omit for the root): the folder's boxes plus tree counts, as `listFolderBoxes`. */
export async function GET(request: NextRequest) {
  const parent = request.nextUrl.searchParams.get("parent")
  if (parent !== null && !isUuid(parent)) return badRequest("Invalid parent")
  return serveDashboardRead("boxes", (data, userId) => data.listFolderBoxes(userId, parent))
}
