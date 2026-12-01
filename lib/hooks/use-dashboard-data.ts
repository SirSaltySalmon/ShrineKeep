"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { Box, Item, Tag } from "@/lib/types"
import { sortTagsByColorThenName } from "@/lib/utils"
import { getDashboardBrowserReads } from "@/lib/data/dashboard/client"
import { dashboardKeys, folderScope } from "@/lib/dashboard/query-keys"
import { folderItemsQueryOptions, folderUnacquiredQueryOptions } from "@/lib/hooks/dashboard-folder-queries"
import {
  boxTreeFolder,
  buildBoxTree,
  indexBoxTree,
  type BoxTree,
  type BoxTreeResult,
} from "@/lib/dashboard/box-tree"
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
  /** The server found the box tree too large to load at once: read folder by folder from the start. */
  boxTreeTooLarge?: boolean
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
const NO_BOXES: Box[] = []

/**
 * The owners whose collection was found too large for one box-tree read. Kept
 * for the life of the page, so each refresh does not ask again only to be
 * refused; by owner, so another account signing in on the same page is asked.
 */
const boxTreeRefusedFor = new Set<string>()
const boxTreeListeners = new Set<() => void>()

function markBoxTreeTooLarge(userId: string): void {
  if (boxTreeRefusedFor.has(userId)) return
  boxTreeRefusedFor.add(userId)
  boxTreeListeners.forEach((listener) => listener())
}

function subscribeBoxTreeMode(listener: () => void): () => void {
  boxTreeListeners.add(listener)
  return () => {
    boxTreeListeners.delete(listener)
  }
}

/** For tests. */
export function resetBoxTreeMode(): void {
  boxTreeRefusedFor.clear()
  boxTreeListeners.forEach((listener) => listener())
}

/**
 * Read the whole box tree, sending the revision of the tree already held, so
 * an unchanged tree costs one small round trip and comes back as the same
 * object (nothing derived from it is worked out again). Null when the
 * collection is too large for one read.
 */
export async function fetchBoxTree(
  read: (haveRevision: string | null) => Promise<BoxTreeResult>,
  held: BoxTree | null | undefined
): Promise<BoxTree | null> {
  let result = await read(held?.revision ?? null)
  // "Unchanged" for a tree this caller does not hold: ask for the rows.
  if (result.status === "unchanged" && !held) result = await read(null)
  if (result.status === "too-large") return null
  if (result.status === "unchanged") return held as BoxTree
  return buildBoxTree(result.boxes, result.revision)
}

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
  boxTreeTooLarge = false,
}: UseDashboardDataParams) {
  const queryClient = useQueryClient()
  const trimmedSearch = searchQuery.trim()
  const queryEnabled = Boolean(userId)
  const boxesKey = dashboardKeys.boxes(userId, folderScope(currentBoxId))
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

  // One read of the whole box tree serves every folder, count and breadcrumb. Past
  // `BOX_TREE_MAX_BOXES` (or when it fails) the per-folder reads below take over, as before.
  const treeKey = dashboardKeys.tree(userId)
  const treeModeRefused = useSyncExternalStore(
    subscribeBoxTreeMode,
    () => Boolean(userId) && boxTreeRefusedFor.has(userId as string),
    () => false
  )
  const treeRefused = treeModeRefused || boxTreeTooLarge
  useEffect(() => {
    if (boxTreeTooLarge && userId) markBoxTreeTooLarge(userId)
  }, [boxTreeTooLarge, userId])
  const treeQuery = useQuery({
    queryKey: treeKey,
    enabled: queryEnabled && !treeRefused,
    // The per-folder reads take over when this fails: one retry, not three, before they do.
    retry: 1,
    queryFn: async (): Promise<BoxTree | null> => {
      const tree = await fetchBoxTree(
        (have) => reads.loadBoxTree(userId as string, have),
        queryClient.getQueryData<BoxTree | null>(treeKey)
      )
      if (!tree) markBoxTreeTooLarge(userId as string)
      return tree
    },
  })
  const treeIndex = useMemo(
    () => (!treeRefused && treeQuery.data ? indexBoxTree(treeQuery.data) : null),
    [treeRefused, treeQuery.data],
  )
  /**
   * The tree holds the open box (always true at the root). A box it lacks was made or moved
   * elsewhere since it was read: this folder is read on its own while the tree is read again.
   */
  const treeHasView = treeIndex !== null && (!currentBoxId || treeIndex.byId.has(currentBoxId))
  /** No tree yet, but one is on its way: the per-folder read waits for it instead of racing it. */
  const treeWaiting =
    queryEnabled && !treeRefused && !treeIndex && treeQuery.data !== null && !treeQuery.isError
  useEffect(() => {
    if (treeIndex && !treeHasView) void queryClient.invalidateQueries({ queryKey: treeKey })
    // Once per tree that lacks the view: an unchanged answer returns the same tree, so this stops.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeIndex, treeHasView])

  const boxesQuery = useQuery({
    queryKey: boxesKey,
    enabled: queryEnabled && !treeHasView && !treeWaiting,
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

  // Key and read come from the same factories the prefetch on intent uses.
  const itemsQuery = useQuery({
    ...folderItemsQueryOptions(reads, userId, currentBoxId, trimmedSearch),
    enabled: queryEnabled,
    initialData: !currentBoxId && !trimmedSearch ? initialItems : undefined,
    // A search in the same box keeps the previous results (under the skeleton) until the new
    // ones arrive, so each keystroke does not collapse the grid to an unknown size.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[3] === scopeId ? previousData : undefined,
  })

  const unacquiredQuery = useQuery({
    ...folderUnacquiredQueryOptions(reads, userId, currentBoxId),
    enabled: queryEnabled && Boolean(currentBoxId),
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
  // With the tree in hand this view's boxes are already here.
  const boxesPending = treeHasView
    ? false
    : treeWaiting
      ? boxesQuery.data === undefined
      : boxesQuery.isLoading
  const folderLoading =
    boxesPending ||
    itemsQuery.isLoading ||
    itemsQuery.isPlaceholderData ||
    unacquiredQuery.isLoading ||
    ownerSharingQuery.isPending

  const setUserTags = (tags: Tag[]) => {
    queryClient.setQueryData(tagsKey, sortTagsByColorThenName(tags))
  }

  // Every change to boxes or items raises the owner's sharing revision, which a later save of
  // sharing settings must present. The sharing entry is otherwise read only after an edit, so
  // an edit has to say so.
  const sharingChanged = () => {
    void queryClient.invalidateQueries({ queryKey: ownerSharingKey })
  }

  const loadBoxes = async (affected: AffectedBoxInput = undefined) => {
    sharingChanged()
    // Every folder comes from the tree: read it again (an unchanged one costs one small round
    // trip). While it is not in use (it failed) the per-folder reads are refreshed as well.
    const tree = treeRefused ? undefined : queryClient.invalidateQueries({ queryKey: treeKey })
    if (tree && treeIndex) {
      await tree
      if (queryClient.getQueryData(treeKey) !== null) return
      // The write took the tree past the limit: the per-folder reads take over, and what they
      // hold from earlier (the page's own root boxes) is out of date.
      await queryClient.invalidateQueries({ queryKey: dashboardKeys.boxesOf(userId) })
      return
    }

    const affectedBoxes = normalizeAffectedBoxes(affected)
    if (affectedBoxes.length === 0) {
      await Promise.all([tree, queryClient.invalidateQueries({ queryKey: dashboardKeys.boxesOf(userId) })])
      return
    }

    await Promise.all([
      tree,
      ...affectedBoxes.map((boxId) =>
        queryClient.invalidateQueries({
          queryKey: dashboardKeys.boxes(userId, toScopeId(boxId)),
        })
      ),
    ])
  }

  const loadItems = async (affected: AffectedBoxInput = undefined) => {
    sharingChanged()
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
    // The tree's row, so every folder, crumb and dialog derived from it shows the change.
    queryClient.setQueryData(treeKey, (old: BoxTree | null | undefined) => {
      if (!old) return old
      return { ...old, boxes: old.boxes.map((box) => (box.id === id ? { ...box, ...patch } : box)) }
    })
    queryClient.setQueryData(boxesKey, (old: BoxesQueryData | undefined) => {
      if (!old) return old
      return {
        ...old,
        boxes: old.boxes.map((box) => (box.id === id ? { ...box, ...patch } : box)),
      }
    })
  }

  const descendantCounts = treeHasView && treeIndex
    ? treeIndex.descendantCounts
    : boxesQuery.data?.descendantCounts ?? initialDescendantCounts

  // Every folder load brings the whole box tree, so the tree loaded for the view being left
  // already says how many boxes the next view holds. Kept across views for that reason.
  const [knownChildBoxCounts, setKnownChildBoxCounts] = useState(initialChildBoxCounts)
  const latestChildBoxCounts = boxesQuery.data?.childBoxCounts
  if (latestChildBoxCounts && latestChildBoxCounts !== knownChildBoxCounts) {
    setKnownChildBoxCounts(latestChildBoxCounts)
  }
  /** Boxes this view holds: exact once loaded, from the last tree before that, else unknown. */
  const treeFolder = treeHasView && treeIndex ? boxTreeFolder(treeIndex, currentBoxId) : null
  const expectedBoxCount: number | undefined = treeFolder
    ? treeFolder.length
    : boxesQuery.data
      ? boxesQuery.data.boxes.length
      : knownChildBoxCounts
        ? (knownChildBoxCounts[scopeId] ?? 0)
        : undefined

  // From the tree when it is in use (the same array while the tree is unchanged), else this folder's read.
  const boxes = useMemo(
    () => (treeFolder ? (treeFolder as Box[]) : boxesQuery.data?.boxes ?? NO_BOXES),
    [treeFolder, boxesQuery.data?.boxes],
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
    /** True while this view's boxes are not in hand: the boxes part of `folderLoading`. */
    boxesPending,
    expectedBoxCount,
    /**
     * The whole box tree, indexed (`lib/dashboard/box-tree.ts`), or null while the
     * dashboard reads folder by folder. Breadcrumb paths and rows by id come from it.
     */
    boxTree: treeIndex,
    /** False until this view's items (or, during a search, the previous results) are in hand. */
    itemsLoaded: itemsQuery.data !== undefined,
    loadBoxes,
    loadItems,
    patchBox,
    refreshOwnerSharing,
    setOwnerSharing,
  }
}
