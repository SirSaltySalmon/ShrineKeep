import type { DashboardBrowserReads } from "@/lib/data/dashboard/client"
import { dashboardKeys, folderScope } from "@/lib/dashboard/query-keys"
import type { Item } from "@/lib/types"
import { normalizeItem } from "@/lib/utils"

/**
 * The key and read of one folder's queries, shared by `useDashboardData` and the prefetch on
 * intent, so a prefetched entry is exactly the one the dashboard reads after the click.
 *
 * Only `queryKey` and `queryFn`: freshness comes from the query client's defaults, and the
 * hook adds its own `initialData`, `placeholderData` and `enabled`.
 */

/** The collection items of one folder (`null` for the top level), for one trimmed search text. */
export function folderItemsQueryOptions(
  reads: DashboardBrowserReads,
  userId: string | undefined,
  boxId: string | null,
  search: string,
) {
  return {
    queryKey: dashboardKeys.items(userId, folderScope(boxId), search),
    queryFn: async (): Promise<Item[]> => {
      const rows = await reads.listFolderItems(userId as string, boxId, search)
      return rows.map(normalizeItem) as unknown as Item[]
    },
  }
}

/** The wishlist items that target one box. The top level has none, so it reads nothing there. */
export function folderUnacquiredQueryOptions(
  reads: DashboardBrowserReads,
  userId: string | undefined,
  boxId: string | null,
) {
  return {
    queryKey: dashboardKeys.unacquired(userId, folderScope(boxId)),
    queryFn: async (): Promise<Item[]> => {
      if (!boxId) return []
      const rows = await reads.listWishlistForBox(userId as string, boxId)
      return rows.map(normalizeItem) as unknown as Item[]
    },
  }
}
