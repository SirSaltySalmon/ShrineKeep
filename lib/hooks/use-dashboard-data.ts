"use client"

import { useMemo, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { Box, Item, Tag } from "@/lib/types"
import { normalizeItem, sortTagsByColorThenName } from "@/lib/utils"
import { getDashboardBrowserReads } from "@/lib/data/dashboard/client"
import { dashboardKeys, folderScope } from "@/lib/dashboard/query-keys"
import {
  ROOT_BOX_SCOPE,
  normalizeBox,
  parseOwnerSharingSummary,
  type DashboardOwnerSharing,
} from "@/lib/sharing/box-editor"

interface UseDashboardDataParams {
  userId: string | undefined
  supabase: any
  currentBoxId: string | null
  searchQuery: string
  initialBoxes: Box[]
  initialItems: Item[]
  initialUserTags: Tag[]
  initialDescendantCounts?: Record<string, number>
  /** Direct child-box counts for the whole tree (`countChildBoxesByParent`), from the server render. */
  initialChildBoxCounts?: Record<string, number>
  initialOwnerSharing?: DashboardOwnerSharing
}

type AffectedBoxInput = string | null | Array<string | null> | undefined

interface BoxesQueryData {
  boxes: Box[]
  descendantCounts: Record<string, number>
  /** Direct child-box counts for every box in the tree, not only this folder's. */
  childBoxCounts?: Record<string, number>
}

/** One array for "nothing loaded", so the lists keep their identity between renders. */
const NO_ITEMS: Item[] = []

export function useDashboardData({
  userId,
  supabase,
  currentBoxId,
  searchQuery,
  initialBoxes,
  initialItems,
  initialUserTags,
  initialDescendantCounts = {},
  initialChildBoxCounts,
  initialOwnerSharing,
}: UseDashboardDataParams) {
  const queryClient = useQueryClient()
  const trimmedSearch = searchQuery.trim()
  const queryEnabled = Boolean(userId)
  const boxesKey = dashboardKeys.boxes(userId, folderScope(currentBoxId))
  const itemsKey = dashboardKeys.items(userId, folderScope(currentBoxId), trimmedSearch)
  const unacquiredKey = dashboardKeys.unacquired(userId, folderScope(currentBoxId))
  const tagsKey = dashboardKeys.tags(userId)
  const ownerSharingKey = dashboardKeys.ownerSharing(userId)
  // Supabase mode: the direct browser queries. Neo4j mode: `/api/data/dashboard/*` routes.
  const reads = useMemo(() => getDashboardBrowserReads(supabase), [supabase])
  const toScopeId = (boxId: string | null) => boxId ?? ROOT_BOX_SCOPE
  const scopeId = toScopeId(currentBoxId)

  const normalizeAffectedBoxes = (affected: AffectedBoxInput): Array<string | null> => {
    if (Array.isArray(affected)) {
      const unique: Array<string | null> = []
      for (const boxId of affected) {
        if (!unique.includes(boxId)) unique.push(boxId)
      }
      return unique
    }
    if (affected === undefined) return []
    return [affected]
  }

  const boxesQuery = useQuery({
    queryKey: boxesKey,
    enabled: queryEnabled,
    initialData: !currentBoxId && !trimmedSearch
      ? {
          boxes: initialBoxes,
          descendantCounts: initialDescendantCounts,
          childBoxCounts: initialChildBoxCounts,
        }
      : undefined,
    queryFn: async (): Promise<BoxesQueryData> => {
      // One folder read brings the whole tree's counts (Supabase: the folder plus one
      // `select("id, parent_box_id")` tree read; Neo4j: one route call, counted in Cypher).
      const folder = await reads.listFolderBoxes(userId as string, currentBoxId)
      return {
        boxes: folder.boxes.map((row: Box) => normalizeBox(row, folder.descendantCounts)),
        descendantCounts: folder.descendantCounts,
        childBoxCounts: folder.childBoxCounts,
      }
    },
  })

  const itemsQuery = useQuery({
    queryKey: itemsKey,
    enabled: queryEnabled,
    initialData: !currentBoxId && !trimmedSearch ? initialItems : undefined,
    // A search in the same box keeps the previous results (under the skeleton) until the new
    // ones arrive, so each keystroke does not collapse the grid to an unknown size.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[3] === scopeId ? previousData : undefined,
    queryFn: async (): Promise<Item[]> => {
      const rows = await reads.listFolderItems(userId as string, currentBoxId, trimmedSearch)
      return rows.map(normalizeItem) as unknown as Item[]
    },
  })

  const unacquiredQuery = useQuery({
    queryKey: unacquiredKey,
    enabled: queryEnabled && Boolean(currentBoxId),
    queryFn: async (): Promise<Item[]> => {
      if (!currentBoxId) return []
      const rows = await reads.listWishlistForBox(userId as string, currentBoxId)
      return rows.map(normalizeItem) as unknown as Item[]
    },
  })

  const tagsQuery = useQuery({
    queryKey: tagsKey,
    enabled: queryEnabled,
    initialData: initialUserTags,
    queryFn: async (): Promise<Tag[]> => {
      return sortTagsByColorThenName(await reads.listTags(userId as string))
    },
  })

  const ownerSharingQuery = useQuery({
    queryKey: ownerSharingKey,
    enabled: queryEnabled,
    initialData: initialOwnerSharing,
    queryFn: async (): Promise<DashboardOwnerSharing> => {
      const res = await fetch("/api/settings/profile")
      if (res.status === 404) return { available: false }
      if (!res.ok) throw new Error("Failed to load sharing profile")
      const parsed = parseOwnerSharingSummary(await res.json())
      if (!parsed) throw new Error("Failed to load sharing profile")
      return parsed
    },
  })

  const loading = boxesQuery.isLoading || itemsQuery.isLoading
  // "No data for this view yet", not "a read is in flight": a background refetch (focus, an
  // invalidation after an edit) keeps the cards, and an open item dialog, on screen. A search in
  // the same box still covers the previous results, which are a placeholder.
  const folderLoading =
    boxesQuery.isFetching ||
    itemsQuery.isLoading ||
    itemsQuery.isPlaceholderData ||
    unacquiredQuery.isLoading ||
    ownerSharingQuery.isPending

  const setUserTags = (tags: Tag[]) => {
    queryClient.setQueryData(tagsKey, sortTagsByColorThenName(tags))
  }

  const loadBoxes = async (affected: AffectedBoxInput = undefined) => {
    const affectedBoxes = normalizeAffectedBoxes(affected)
    if (affectedBoxes.length === 0) {
      await queryClient.invalidateQueries({ queryKey: dashboardKeys.boxesOf(userId) })
      return
    }

    await Promise.all(
      affectedBoxes.map((boxId) =>
        queryClient.invalidateQueries({
          queryKey: dashboardKeys.boxes(userId, toScopeId(boxId)),
        })
      )
    )
  }

  const loadItems = async (affected: AffectedBoxInput = undefined) => {
    const affectedBoxes = normalizeAffectedBoxes(affected)
    if (affectedBoxes.length === 0) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dashboardKeys.itemsOf(userId) }),
        queryClient.invalidateQueries({ queryKey: dashboardKeys.unacquiredOf(userId) }),
      ])
      return
    }

    await Promise.all(
      affectedBoxes.map((boxId) => {
        const scopeId = toScopeId(boxId)
        return Promise.all([
          queryClient.invalidateQueries({
            predicate: (query) => {
              const queryKey = query.queryKey
              return (
                Array.isArray(queryKey) &&
                queryKey[0] === "dashboard" &&
                queryKey[1] === "items" &&
                queryKey[2] === userId &&
                queryKey[3] === scopeId
              )
            },
          }),
          queryClient.invalidateQueries({
            queryKey: dashboardKeys.unacquired(userId, scopeId),
          }),
        ])
      })
    )
  }

  const setUnacquiredItems = (next: Item[]) => {
    queryClient.setQueryData(unacquiredKey, next)
  }

  const refreshOwnerSharing = async () => {
    await queryClient.invalidateQueries({ queryKey: ownerSharingKey })
  }

  const setOwnerSharing = (next: DashboardOwnerSharing) => {
    queryClient.setQueryData(ownerSharingKey, next)
  }

  const patchBox = (id: string, patch: Partial<Box>) => {
    queryClient.setQueryData(boxesKey, (old: BoxesQueryData | undefined) => {
      if (!old) return old
      return {
        ...old,
        boxes: old.boxes.map((box) => (box.id === id ? { ...box, ...patch } : box)),
      }
    })
  }

  const descendantCounts = boxesQuery.data?.descendantCounts ?? initialDescendantCounts

  // Every folder load brings the whole box tree, so the tree loaded for the view being left
  // already says how many boxes the next view holds. Kept across views for that reason.
  const [knownChildBoxCounts, setKnownChildBoxCounts] = useState(initialChildBoxCounts)
  const latestChildBoxCounts = boxesQuery.data?.childBoxCounts
  if (latestChildBoxCounts && latestChildBoxCounts !== knownChildBoxCounts) {
    setKnownChildBoxCounts(latestChildBoxCounts)
  }
  /** Boxes this view holds: exact once loaded, from the last tree before that, else unknown. */
  const expectedBoxCount: number | undefined = boxesQuery.data
    ? boxesQuery.data.boxes.length
    : knownChildBoxCounts
      ? (knownChildBoxCounts[scopeId] ?? 0)
      : undefined

  const boxes = useMemo(
    () => boxesQuery.data?.boxes ?? [],
    [boxesQuery.data?.boxes],
  )

  return {
    boxes,
    descendantCounts,
    ownerSharing: ownerSharingQuery.data,
    items: itemsQuery.data ?? NO_ITEMS,
    unacquiredItems: currentBoxId ? unacquiredQuery.data ?? NO_ITEMS : NO_ITEMS,
    setUnacquiredItems,
    userTags: tagsQuery.data ?? [],
    setUserTags,
    loading,
    folderLoading,
    expectedBoxCount,
    /** False until this view's items (or, during a search, the previous results) are in hand. */
    itemsLoaded: itemsQuery.data !== undefined,
    loadBoxes,
    loadItems,
    patchBox,
    refreshOwnerSharing,
    setOwnerSharing,
  }
}
