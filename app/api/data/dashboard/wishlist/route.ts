import type { NextRequest } from "next/server"
import { badRequest, isUuid, serveDashboardRead } from "@/lib/data/dashboard/http"

/** GET ?box=<box id>: unacquired wishlist items targeting the box, newest first. */
export async function GET(request: NextRequest) {
  const box = request.nextUrl.searchParams.get("box")
  if (!isUuid(box)) return badRequest("Invalid box")
  return serveDashboardRead("wishlist", (data, userId) => data.listWishlistForBox(userId, box))
}
