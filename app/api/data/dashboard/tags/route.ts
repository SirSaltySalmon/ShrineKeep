import { serveDashboardRead } from "@/lib/data/dashboard/http"

/** GET: the signed-in user's tags (unsorted, as the `tags` table query returns them). */
export async function GET() {
  return serveDashboardRead("tags", (data, userId) => data.listTags(userId))
}
