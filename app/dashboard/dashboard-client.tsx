"use client"

import { useState, useEffect, useMemo, useCallback } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Search, Sword, Filter, Sparkle } from "lucide-react"
import { DndContext } from "@dnd-kit/core"
import { createSupabaseClient } from "@/lib/supabase/client"
import { getClientDataBackend } from "@/lib/data/backend"
import { getDashboardBrowserReads } from "@/lib/data/dashboard/client"
import type { Box, Item, Tag } from "@/lib/types"
import { DEFAULT_SEARCH_FILTERS, hasAnySearchFilter, type SearchFiltersState } from "@/lib/types"
import {
  buildSearchUrl,
  getLocalItemSearchEmptyCopy,
  itemMatchesLocalSearch,
  sortTagsByColorThenName,
} from "@/lib/utils"
import { collectItemTags, filterItemsByIncludeTags, getHiddenItemIds, toggleIncludeTag } from "@/lib/tag-quick-filter"
import AdvancedSearchFilters from "@/components/advanced-search-filters"
import TagQuickFilter from "@/components/tag-quick-filter"
import CardDensityToggle from "@/components/card-density-toggle"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { dashboardDndCollisionDetection } from "@/lib/dashboard-dnd-collision"
import { ITEM_DRAG_ID_PREFIX } from "@/lib/dashboard-drop-targets"
import BoxGrid from "@/components/box-grid"
import BoxDialog from "@/components/box-dialog"
import BoxStatsDialog from "@/components/box-stats-dialog"
import BoxStatsPanel from "@/components/box-stats-panel"
import ItemGrid from "@/components/item-grid"
import MoveToParentZone from "@/components/move-to-parent-zone"
import Breadcrumbs from "@/components/breadcrumbs"
import { useDashboardSelection } from "@/lib/hooks/use-dashboard-selection"
import { SelectionModeToggle } from "@/components/selection-mode-toggle"
import { SelectionActionBar } from "@/components/selection-action-bar"
import { useCopiedItem } from "@/lib/copied-item-context"
import UpsellModal from "@/components/upsell-modal"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import MarkAcquiredDialog from "@/components/mark-acquired-dialog"
import { markItemAcquired } from "@/lib/items/mark-acquired"
import { useLiveSubscription } from "@/lib/hooks/use-live-subscription"
import { useDashboardData } from "@/lib/hooks/use-dashboard-data"
import { dashboardSeedEntries, useServerSeed } from "@/lib/hooks/use-server-seed"
import { boxTreePath, type BoxTree } from "@/lib/dashboard/box-tree"
import { dashboardKeys } from "@/lib/dashboard/query-keys"
import { useFolderPrefetch } from "@/lib/hooks/use-folder-prefetch"
import { FolderPrefetchProvider } from "@/components/folder-prefetch"
import { useDashboardDialogs } from "@/lib/hooks/use-dashboard-dialogs"
import { useDashboardDnd } from "@/lib/hooks/use-dashboard-dnd"
import { useCollectionInvalidation } from "@/lib/dashboard/invalidate"
import { useMobileSafariDragGuard } from "@/lib/hooks/use-mobile-safari-drag-guard"
import { useAgentSuggestions } from "@/lib/hooks/use-agent-suggestions"
import AgentSuggestionReviewDialog from "@/components/agent-suggestion-review-dialog"
import WebMcpStatusPanel from "@/components/webmcp-status-panel"
import AgentStagingInbox from "@/components/agent-staging-inbox"
import { type DashboardOwnerSharing } from "@/lib/sharing/box-editor"
import { RootAudiencePanel } from "@/components/sharing/root-audience-panel"
import {
  coachStorageKey,
  initialCoachState,
  parseCoachState,
  reduceCoach,
  type CoachEvent,
  type CoachState,
} from "@/lib/webmcp/first-run-coach"
import { chooseFirstRun, coachToolsSettled, FIRST_RUN_CHECK_TIMEOUT_MS } from "@/lib/webmcp/first-run-chooser"

const DASHBOARD_DND_CONTEXT_ID = "dashboard-dnd-context"

interface DashboardClientProps {
  aiWidgetVisible?: boolean
  tutorialResetAt?: string | null
  user: any
  /** Chart overlay preference from user_settings (separate from theme). */
  initialGraphOverlay?: boolean
  isPro?: boolean
  subscriptionStatus?: "active" | "canceled" | "past_due" | null
  /** ISO timestamp: end of Pro access during past_due grace */
  pastDueGraceEndsAt?: string | null
  itemCount?: number
  /** null when Pro (unlimited) */
  itemCap?: number | null
  /** Tutorial completed or skipped; can be reset in Personal settings. */
  demoPromptDismissed?: boolean
  initialBoxes?: Box[]
  initialItems?: Item[]
  initialUserTags?: Tag[]
  initialDescendantCounts?: Record<string, number>
  initialChildBoxCounts?: Record<string, number>
  initialOwnerSharing?: DashboardOwnerSharing
  /**
   * The owner's whole box tree from the server render, normalized. Null when it
   * is too large for one read (folders are then read one at a time).
   */
  initialBoxTree?: BoxTree | null
  /** When the server read the props (`Date.now()` there): the cache is seeded as of then. */
  serverRenderedAt?: number
  /** The server's read failed and the props are empty: nothing is seeded and the browser reads for itself. */
  loadFailed?: boolean
}

export default function DashboardClient({
  aiWidgetVisible = true,
  tutorialResetAt = null,
  user,
  initialGraphOverlay = true,
  isPro = false,
  subscriptionStatus = null,
  pastDueGraceEndsAt: pastDueGraceEndsAtProp = null,
  itemCount = 0,
  itemCap = null,
  demoPromptDismissed = false,
  initialBoxes = [],
  initialItems = [],
  initialUserTags = [],
  initialDescendantCounts = {},
  initialChildBoxCounts,
  initialOwnerSharing,
  initialBoxTree,
  serverRenderedAt,
  loadFailed = false,
}: DashboardClientProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createSupabaseClient()

  // Post-payment confirmation banner
  const [showUpgradedBanner, setShowUpgradedBanner] = useState(() => searchParams.get("upgraded") === "true")
  const [currentBoxId, setCurrentBoxId] = useState<string | null>(null)
  const [currentBox, setCurrentBox] = useState<Box | null>(null)
  // Ancestor chain as last loaded by <Breadcrumbs>; reused to name the move-to-parent target.
  const [breadcrumbPath, setBreadcrumbPath] = useState<Box[]>([])
  const [searchQuery, setSearchQuery] = useState("")
  // The server's render goes into the query cache before the hooks below read it: the first
  // render makes no request, and an older cache from an earlier visit does not win over it.
  useServerSeed({
    serverRenderedAt,
    loadFailed,
    refetchOnFailure: dashboardKeys.all,
    entries: () =>
      dashboardSeedEntries({
        userId: user?.id,
        boxTree: initialBoxTree,
        rootBoxes: initialBoxes,
        descendantCounts: initialDescendantCounts,
        childBoxCounts: initialChildBoxCounts,
        rootItems: initialItems,
        tags: initialUserTags,
        ownerSharing: initialOwnerSharing,
      }),
  })
  const {
    boxes,
    descendantCounts,
    ownerSharing,
    items,
    unacquiredItems,
    userTags,
    loading,
    folderLoading,
    expectedBoxCount,
    itemsLoaded,
    loadBoxes,
    loadItems,
    patchBox,
    setUserTags,
    setOwnerSharing,
    boxTree,
  } = useDashboardData({
    userId: user?.id,
    supabase,
    currentBoxId,
    searchQuery,
    initialBoxes,
    initialItems,
    initialUserTags,
    initialDescendantCounts,
    initialChildBoxCounts,
    initialOwnerSharing,
    // Null from the server means too large for one read, not missing: skip asking again.
    boxTreeTooLarge: initialBoxTree === null && !loadFailed,
  })
  // The chain to the open box, from the tree when it holds that box (no request), else left
  // to <Breadcrumbs> to load.
  const treePath = useMemo(
    () =>
      boxTree && (!currentBoxId || boxTree.byId.has(currentBoxId)) ? boxTreePath(boxTree, currentBoxId) : undefined,
    [boxTree, currentBoxId]
  )
  // The open box's row: the tree's when it has it. Otherwise `currentBox` is set by a click on
  // a card or crumb; when the view moved without one (the open box was deleted, so its parent
  // is shown) the breadcrumb chain has it.
  const openBox =
    currentBoxId == null
      ? null
      : (boxTree?.byId.get(currentBoxId) ??
        (currentBox?.id === currentBoxId
          ? currentBox
          : (breadcrumbPath.find((box) => box.id === currentBoxId) ?? null)))
  const [activeItemsTab, setActiveItemsTab] = useState<"items" | "unacquired">("items")
  const {
    editBox,
    setEditBox,
    showEditBoxDialog,
    setShowEditBoxDialog,
    showDemoOfferDialog,
    setShowDemoOfferDialog,
    demoSeedLoading,
    setDemoSeedLoading,
    demoSeedError,
    setDemoSeedError,
    itemToMark,
    setItemToMark,
    markingAcquired,
    setMarkingAcquired,
    showItemCapUpsell,
    setShowItemCapUpsell,
    openEditBox,
  } = useDashboardDialogs()
  const [statsBoxId, setStatsBoxId] = useState<string>("root")
  const [statsBoxName, setStatsBoxName] = useState<string>("Root")
  const [showStatsDialog, setShowStatsDialog] = useState(false)
  // The stats are cached per owner and read again after an edit (lib/dashboard/invalidate.ts).
  const { invalidateStats } = useCollectionInvalidation()
  const [searchFilters, setSearchFilters] = useState<SearchFiltersState>(DEFAULT_SEARCH_FILTERS)
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false)
  const [selectionMode, setSelectionMode] = useState(false)
  // Hovering or tabbing to a box card or crumb reads that folder ahead of the click.
  const prefetchFolder = useFolderPrefetch({ userId: user?.id, supabase, searchQuery, currentBoxId })
  const {
    liveItemCount,
    liveIsPro,
    liveSubscriptionStatus,
    livePastDueGraceEndsAt,
    pastDueGraceDays,
    refreshSubscriptionCounts,
  } = useLiveSubscription({
    itemCount,
    isPro,
    subscriptionStatus,
    pastDueGraceEndsAt: pastDueGraceEndsAtProp,
  })
  const {
    selectedItemIds,
    setSelectedItemIds,
    selectedBoxIds,
    setSelectedBoxIds,
    registerItemCardRef,
    registerBoxCardRef,
    handleMouseDown,
    MarqueeOverlay,
    clearSelection,
    hasSelection,
    toggleBoxSelection,
    isBoxSelected,
  } = useDashboardSelection(currentBoxId)
  const { dndMoveLoading, dndActiveId, setDndActiveId, sensors, handleDragEnd } = useDashboardDnd({
    currentBoxId,
    currentBox: openBox,
    items,
    boxes,
    selectedItemIds,
    selectedBoxIds,
    loadItems,
    loadBoxes,
  })
  const itemDragActive = dndActiveId?.startsWith(ITEM_DRAG_ID_PREFIX) ?? false
  useMobileSafariDragGuard(dndActiveId !== null)
  const contentSkeletonLoading = folderLoading || dndMoveLoading
  const { copiedItemRefs, copiedBoxRefs } = useCopiedItem()
  const selectedItems = useMemo(() => {
    const fromCollection = items.filter((i) => selectedItemIds.has(i.id))
    const fromUnacquired = unacquiredItems.filter((i) => selectedItemIds.has(i.id))
    return [...fromCollection, ...fromUnacquired]
  }, [items, unacquiredItems, selectedItemIds])

  const searchedUnacquiredItems = useMemo(() => {
    const query = searchQuery.trim()
    if (!query) return unacquiredItems
    return unacquiredItems.filter((item) => itemMatchesLocalSearch(item, query))
  }, [unacquiredItems, searchQuery])

  // Tag chips and the Filters panel share `searchFilters.includeTags`. Locally it narrows each
  // grid to the included tags that grid actually has; tags from other boxes are left to search.
  const includeTags = searchFilters.includeTags
  const visibleItems = useMemo(() => filterItemsByIncludeTags(items, includeTags), [items, includeTags])
  const visibleUnacquiredItems = useMemo(
    () => filterItemsByIncludeTags(searchedUnacquiredItems, includeTags),
    [searchedUnacquiredItems, includeTags]
  )

  const hasUnacquiredTab = !!currentBoxId && unacquiredItems.length > 0
  const showingUnacquiredTab = hasUnacquiredTab && activeItemsTab === "unacquired"
  const itemsInActiveItemsGrid = showingUnacquiredTab ? visibleUnacquiredItems : visibleItems
  const quickFilterSourceItems = showingUnacquiredTab ? searchedUnacquiredItems : items
  const quickFilterTags = useMemo(() => collectItemTags(quickFilterSourceItems), [quickFilterSourceItems])

  // Bulk actions and multi-item drags act on the whole selection, so an item hidden by a tag
  // chip or by the local search (wishlist items) must not stay selected behind the filter.
  const hiddenItemIds = useMemo(
    () => getHiddenItemIds([...items, ...unacquiredItems], [...visibleItems, ...visibleUnacquiredItems]),
    [items, unacquiredItems, visibleItems, visibleUnacquiredItems]
  )
  useEffect(() => {
    if (hiddenItemIds.length === 0) return
    setSelectedItemIds((prev) => {
      const hidden = hiddenItemIds.filter((id) => prev.has(id))
      if (hidden.length === 0) return prev
      const next = new Set(prev)
      for (const id of hidden) next.delete(id)
      return next
    })
  }, [hiddenItemIds, setSelectedItemIds])
  const selectedBoxes = boxes.filter((b) => selectedBoxIds.has(b.id))
  const showSelectionBar = hasSelection || !!copiedItemRefs?.itemIds?.length || !!copiedBoxRefs?.rootBoxIds?.length

  useEffect(() => {
    if (unacquiredItems.length === 0) {
      setActiveItemsTab("items")
    }
  }, [unacquiredItems.length])

  const [coach, setCoach] = useState<CoachState>(() => initialCoachState(user.id))
  const [nameDraft, setNameDraft] = useState("")
  const [coachError, setCoachError] = useState<string | null>(null)
  const [coachBusy, setCoachBusy] = useState(false)
  const [firstRunCheckTimedOut, setFirstRunCheckTimedOut] = useState(false)
  const [firstRunConsumed, setFirstRunConsumed] = useState(false)
  const [showTutorialComplete, setShowTutorialComplete] = useState(false)

  useEffect(() => {
    const stored = parseCoachState(
      typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(coachStorageKey(tutorialResetAt)),
      user.id
    )
    setCoach(stored)
    setNameDraft(stored.collectionName)
  }, [user.id, tutorialResetAt])

  const dispatchCoach = useCallback(
    (event: CoachEvent) => {
      setCoach((prev) => {
        const next = reduceCoach(prev, event)
        try {
          sessionStorage.setItem(coachStorageKey(tutorialResetAt), JSON.stringify(next))
        } catch {
          /* ignore */
        }
        return next
      })
    },
    [tutorialResetAt]
  )

  // chooseFirstRun() only asks whether the tool check has outlasted its timeout, so one timer
  // at that threshold is enough; a ticking clock would re-render the dashboard all session.
  useEffect(() => {
    setFirstRunCheckTimedOut(false)
    const id = window.setTimeout(() => setFirstRunCheckTimedOut(true), FIRST_RUN_CHECK_TIMEOUT_MS)
    return () => window.clearTimeout(id)
  }, [user.id])

  const createBox = async (name: string, description: string) => {
    if (!name.trim()) return

    try {
      if (getClientDataBackend() === "neo4j") {
        // The browser cannot reach the graph: create through the API route.
        const res = await fetch("/api/boxes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: name,
            description: description || null,
            parent_box_id: currentBoxId || null,
          }),
        })
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: unknown }
          throw new Error(typeof body.error === "string" ? body.error : "Failed to create box")
        }
        await loadBoxes()
        return
      }
      const { error } = await supabase
        .from("boxes")
        .insert({
          name: name,
          description: description || null,
          user_id: user.id,
          parent_box_id: currentBoxId || null,
        })
        .select()
        .single()

      if (error) throw error
      await loadBoxes()
    } catch (error) {
      console.error("Error creating box:", error)
    }
  }

  // Every folder, not only the open one: a paste, an agent change or a wishlist item marked
  // acquired can land in any box. Folders not on screen are only marked stale.
  const refreshCurrentBoxData = () => {
    loadItems()
    loadBoxes()
    void invalidateStats()
    void refreshSubscriptionCounts()
  }

  // Narrowing the root audience clamps every box's sharing on the server.
  const handleRootAudienceChange = (next: Extract<DashboardOwnerSharing, { available: true }>) => {
    setOwnerSharing(next)
    loadBoxes()
  }

  const agentSuggestions = useAgentSuggestions({
    userId: user?.id,
    page: "dashboard",
    currentBoxId,
    currentBoxName: openBox?.name ?? "Root",
    selectedItems,
    onApplied: refreshCurrentBoxData,
    onToolStart: (name) => dispatchCoach({ type: "tool_start", name }),
    onApplySuccess: (event) => dispatchCoach({ type: "apply_success", ...event }),
  })

  const firstRun = chooseFirstRun({
    dismissed: demoPromptDismissed || firstRunConsumed,
    coachTools: agentSuggestions.coachToolStatuses,
    elapsedMs: firstRunCheckTimedOut ? FIRST_RUN_CHECK_TIMEOUT_MS : 0,
  })
  const webMcpAvailable = coachToolsSettled(agentSuggestions.coachToolStatuses) === "ready"

  useEffect(() => {
    if (demoPromptDismissed || firstRunConsumed) {
      setShowDemoOfferDialog(false)
    }
  }, [demoPromptDismissed, firstRunConsumed])

  useEffect(() => {
    dispatchCoach({ type: "box_opened", boxId: currentBoxId })
  }, [currentBoxId, dispatchCoach])

  const persistFirstRunConsumed = async () => {
    setCoachBusy(true)
    setCoachError(null)
    try {
      const res = await fetch("/api/demo/prompt/dismiss", { method: "POST" })
      const j = (await res.json()) as { error?: string }
      if (!res.ok) {
        throw new Error(j.error ?? "Failed to save preference")
      }
      setFirstRunConsumed(true)
      setShowDemoOfferDialog(false)
      router.refresh()
    } catch (e) {
      const message = e instanceof Error ? e.message : "Something went wrong"
      setCoachError(message)
      setDemoSeedError(message)
      throw e
    } finally {
      setCoachBusy(false)
    }
  }

  const handleDismissDemoOffer = async () => {
    setDemoSeedError(null)
    try {
      await persistFirstRunConsumed()
    } catch {
      /* error already stored */
    }
  }

  const handleSeedDemo = async () => {
    if (!user?.id) return
    setDemoSeedError(null)
    setDemoSeedLoading(true)
    try {
      const res = await fetch("/api/demo/seed", { method: "POST" })
      const j = (await res.json()) as { error?: string }
      if (!res.ok) {
        if (res.status === 403 && j.error === "item_limit_reached") {
          setShowItemCapUpsell(true)
          throw new Error("Your plan’s item limit is reached.")
        }
        throw new Error(typeof j.error === "string" ? j.error : "Failed to generate demo")
      }
      setFirstRunConsumed(true)
      setShowDemoOfferDialog(false)
      await Promise.all([
        getClientDataBackend() === "neo4j"
          ? getDashboardBrowserReads(supabase)
              .listTags(user.id)
              // A failed reload keeps the tags already on screen.
              .then(
                (tags) => setUserTags(sortTagsByColorThenName(tags)),
                () => undefined
              )
          : supabase
              .from("tags")
              .select("*")
              .eq("user_id", user.id)
              .then(({ data }) => setUserTags(sortTagsByColorThenName(data ?? []))),
        loadBoxes(),
        // The demo is written to the root even when a box is open.
        loadItems(),
        refreshSubscriptionCounts(),
        invalidateStats(),
      ])
      router.refresh()
    } catch (e) {
      setDemoSeedError(e instanceof Error ? e.message : "Something went wrong")
    } finally {
      setDemoSeedLoading(false)
    }
  }

  useEffect(() => {
    if (coach.step !== "done" || demoPromptDismissed || firstRunConsumed || coachError) return
    setShowTutorialComplete(true)
    void persistFirstRunConsumed().catch(() => setShowTutorialComplete(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coach.step, demoPromptDismissed, firstRunConsumed, coachError])

  const handleMarkAsAcquiredConfirm = async (payload: { acquisitionDate: string; acquisitionPrice: number | null }) => {
    if (!itemToMark) return
    const targetBoxId = itemToMark.wishlist_target_box_id ?? currentBoxId
    if (!targetBoxId) return

    setMarkingAcquired(true)
    try {
      const result = await markItemAcquired({
        id: itemToMark.id,
        acquisitionDate: payload.acquisitionDate,
        acquisitionPrice: payload.acquisitionPrice,
        boxId: targetBoxId,
      })
      setItemToMark(null)
      if (result.ok) {
        refreshCurrentBoxData()
      } else {
        setShowItemCapUpsell(true)
      }
    } catch (error) {
      console.error("Error marking as acquired:", error)
      alert(error instanceof Error ? error.message : "Could not mark the item as acquired.")
    } finally {
      setMarkingAcquired(false)
    }
  }

  const handleBoxClick = (box: Box | null) => {
    if (!box) {
      setCurrentBoxId(null)
      setCurrentBox(null)
      return
    }
    setCurrentBoxId(box.id)
    setCurrentBox(box)
  }

  const handleOpenEditBox = (box: Box) => {
    const latest = boxes.find((entry) => entry.id === box.id) ?? box
    openEditBox(latest)
  }

  // Name the box one level up. The breadcrumb chain loaded for the previous view already
  // holds it (going down, the parent was that view's last crumb; going up, an earlier one),
  // so this needs no request of its own. Until a chain has it, the zone says "Move to parent".
  const parentBoxId = openBox?.parent_box_id ?? null
  const parentBoxName = parentBoxId
    ? (boxTree?.byId.get(parentBoxId) ?? breadcrumbPath.find((box) => box.id === parentBoxId))?.name
    : undefined

  const ActiveItemsIcon = activeItemsTab === "unacquired" ? Sparkle : Sword
  const localSearchEmptyCopy = getLocalItemSearchEmptyCopy(searchQuery, searchFilters)
  const localSearchEmptyText = localSearchEmptyCopy ? (
    <>
      No items in this box match your search.{" "}
      <Link
        href={localSearchEmptyCopy.href}
        className="font-medium text-primary underline underline-offset-2 hover:no-underline"
      >
        Search all items
      </Link>
      <span className="mt-3 block">Or press Enter in the search box to see all matching items.</span>
    </>
  ) : undefined
  // Known for a view already on screen (a refetch, or a search in the same box); a box being
  // opened for the first time has no count yet and gets one row of skeleton cards.
  const expectedItemCount = itemsLoaded ? visibleItems.length : undefined
  // The tag filter changes what the grids show without a load, so it has to say so itself.
  const itemViewKey = includeTags.join(",")
  // An account with no tags has no strip. One with tags always has it, so a box's tags
  // arriving (or a box having none) never moves the grid.
  const tagQuickFilter =
    userTags.length > 0 ? (
      <TagQuickFilter
        tags={quickFilterTags}
        activeTagIds={includeTags}
        loading={!itemsLoaded}
        onToggle={(tagId) => setSearchFilters((prev) => toggleIncludeTag(prev, tagId))}
      />
    ) : undefined
  const tabbedItemsHeader = (
    <div className="flex min-w-0 items-center gap-2">
      <ActiveItemsIcon className="h-4 w-4 shrink-0 sm:h-5 sm:w-5" />
      <TabsList>
        <TabsTrigger value="items">Items</TabsTrigger>
        <TabsTrigger value="unacquired">Wishlist</TabsTrigger>
      </TabsList>
    </div>
  )

  return (
    <>
      <Dialog
        open={showDemoOfferDialog}
        onOpenChange={() => {
          /* Close only via explicit actions (buttons). */
        }}
      >
        <DialogContent
          className="min-w-0 sm:max-w-md [&>button]:hidden"
          onPointerDownOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <DialogHeader className="min-w-0">
            <DialogTitle>Try a sample collection?</DialogTitle>
            <DialogDescription>
              We can add demo boxes, items, tags, photos, and value history so you can explore how ShrineKeep works.
              This adds demo data to your existing library, and you can edit or delete everything later. You can restart
              this tutorial in Settings → Personal.
            </DialogDescription>
          </DialogHeader>
          {demoSeedError ? (
            <p className="text-fluid-sm layout-shrink-visible text-destructive" role="alert">
              {demoSeedError}
            </p>
          ) : null}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={handleDismissDemoOffer} disabled={demoSeedLoading}>
              No, don&apos;t show again
            </Button>
            <Button type="button" onClick={handleSeedDemo} disabled={demoSeedLoading}>
              {demoSeedLoading ? "Generating…" : "Yes, generate demo"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Post-payment confirmation banner */}
      {showUpgradedBanner && (
        <div className="text-fluid-sm flex items-center justify-between border-b border-[hsl(var(--value-color)/0.2)] bg-[hsl(var(--value-color)/0.1)] px-4 py-3 text-[hsl(var(--value-color))]">
          <span>You&apos;re now Pro. Add unlimited items.</span>
          <button
            onClick={() => {
              setShowUpgradedBanner(false)
              router.replace("/dashboard")
            }}
            className="ml-4 opacity-70 hover:opacity-100"
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      {/* past_due warning banner */}
      {liveSubscriptionStatus === "past_due" && (
        <div className="sk-rule-b text-fluid-sm border-destructive/20 bg-destructive/10 px-4 py-3 text-destructive">
          {livePastDueGraceEndsAt ? (
            liveIsPro ? (
              <>
                Your payment failed. Pro access remains on for{" "}
                <strong>
                  {pastDueGraceDays} {pastDueGraceDays === 1 ? "day" : "days"}
                </strong>{" "}
                after your billing period ended, through{" "}
                <strong>
                  {new Date(livePastDueGraceEndsAt).toLocaleDateString(undefined, {
                    weekday: "long",
                    year: "numeric",
                    month: "long",
                    day: "numeric",
                  })}
                </strong>
                . Please update your payment method in{" "}
                <Link href="/settings?tab=billing" className="font-medium underline">
                  Settings → Billing
                </Link>
                .
              </>
            ) : (
              <>
                Your payment failed; your Pro grace period ended on{" "}
                <strong>
                  {new Date(livePastDueGraceEndsAt).toLocaleDateString(undefined, {
                    weekday: "long",
                    year: "numeric",
                    month: "long",
                    day: "numeric",
                  })}
                </strong>
                . Update your payment method in{" "}
                <Link href="/settings?tab=billing" className="font-medium underline">
                  Settings → Billing
                </Link>{" "}
                to restore Pro.
              </>
            )
          ) : (
            <>
              Your payment failed. Pro access may still be active for up to{" "}
              <strong>
                {pastDueGraceDays} {pastDueGraceDays === 1 ? "day" : "days"}
              </strong>{" "}
              after your billing period ends — please update your payment method in{" "}
              <Link href="/settings?tab=billing" className="font-medium underline">
                Settings → Billing
              </Link>
              .
            </>
          )}
        </div>
      )}

      <main
        className="layout-shrink-visible container mx-auto overscroll-y-contain px-4 py-8"
        onMouseDown={handleMouseDown}
      >
        <DndContext
          id={DASHBOARD_DND_CONTEXT_ID}
          sensors={sensors}
          collisionDetection={dashboardDndCollisionDetection}
          onDragStart={({ active }) => setDndActiveId(String(active.id))}
          onDragEnd={(e) => {
            setDndActiveId(null)
            void handleDragEnd(e)
          }}
          onDragCancel={() => setDndActiveId(null)}
        >
          <FolderPrefetchProvider prefetch={prefetchFolder} enabled={!selectionMode && !contentSkeletonLoading}>
            <div className="mb-6 flex min-w-0 flex-wrap items-center justify-between gap-4">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Breadcrumbs
                  currentBoxId={currentBoxId}
                  onBoxClick={handleBoxClick}
                  enableDropTargets={!contentSkeletonLoading}
                  activeDragId={dndActiveId}
                  selectedBoxIds={selectedBoxIds}
                  onPathChange={setBreadcrumbPath}
                  path={treePath}
                />
              </div>
              <div
                className={`flex w-full min-w-0 flex-col gap-2 ${
                  itemDragActive ? "pointer-events-none touch-none" : ""
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="absolute left-3 top-1/2 h-4 w-4 shrink-0 -translate-y-1/2 transform text-muted-foreground" />
                    <Input
                      placeholder="Search items..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault()
                          router.push(buildSearchUrl(searchQuery.trim(), searchFilters))
                        }
                      }}
                      className="w-full min-w-0 pl-10"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => router.push(buildSearchUrl(searchQuery.trim(), searchFilters))}
                    className="shrink-0"
                    title="Search (optional: leave empty for all items)"
                  >
                    <Search className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowAdvancedFilters((v) => !v)}
                    className="shrink-0"
                  >
                    <Filter className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">Filters</span>
                    {hasAnySearchFilter(searchFilters)
                      ? ` (${[
                          searchFilters.includeTags.length,
                          searchFilters.excludeTags.length,
                          searchFilters.tagColors.length,
                          searchFilters.valueMin ? 1 : 0,
                          searchFilters.valueMax ? 1 : 0,
                          searchFilters.acquisitionMin ? 1 : 0,
                          searchFilters.acquisitionMax ? 1 : 0,
                          searchFilters.dateFrom ? 1 : 0,
                          searchFilters.dateTo ? 1 : 0,
                        ].reduce((a, b) => a + b, 0)})`
                      : ""}
                  </Button>
                  <CardDensityToggle />
                </div>
                {showAdvancedFilters && (
                  <AdvancedSearchFilters
                    filters={searchFilters}
                    userTags={userTags}
                    onFiltersChange={setSearchFilters}
                    showClear={hasAnySearchFilter(searchFilters)}
                    onClear={() => setSearchFilters(DEFAULT_SEARCH_FILTERS)}
                    className="w-full min-w-0"
                  />
                )}
              </div>
            </div>

            <WebMcpStatusPanel
              visible={aiWidgetVisible}
              page="dashboard"
              {...agentSuggestions.webMcp}
              coach={
                firstRun === "coach" && !showTutorialComplete
                  ? {
                      state: coach,
                      nameDraft,
                      onNameDraft: setNameDraft,
                      onContinueName: () => dispatchCoach({ type: "set_name", name: nameDraft }),
                      onSkipStep: () => dispatchCoach({ type: "skip_step", boxId: currentBoxId, name: nameDraft }),
                      onSkip: () => void handleDismissDemoOffer(),
                      onSample: () => {
                        setDemoSeedError(null)
                        setShowDemoOfferDialog(true)
                      },
                      busy: coachBusy || demoSeedLoading,
                      error: coachError,
                      webMcpAvailable,
                    }
                  : undefined
              }
              completionNotice={showTutorialComplete}
              onDismissCompletion={() => setShowTutorialComplete(false)}
            />

            <BoxStatsPanel
              boxId={currentBoxId ?? "root"}
              boxName={openBox?.name ?? "Root"}
              ownerId={user.id}
              graphOverlay={initialGraphOverlay}
            />

            {/*
          One render path for loading and loaded: every block below keeps its place and its
          height while a view loads, so nothing under it jumps (docs/DESIGN.md, Layout stability).
        */}
            <BoxGrid
              boxes={boxes}
              loading={contentSkeletonLoading}
              expectedCount={expectedBoxCount}
              ownerId={user.id}
              currentBoxId={currentBoxId}
              onBoxClick={handleBoxClick}
              onRename={handleOpenEditBox}
              onShowStats={(box) => {
                setStatsBoxId(box.id)
                setStatsBoxName(box.name)
                setShowStatsDialog(true)
              }}
              onCreateBox={createBox}
              isBoxSelected={isBoxSelected}
              toggleBoxSelection={toggleBoxSelection}
              selectionMode={selectionMode}
              registerBoxCardRef={registerBoxCardRef}
            />
            {/* In every box, from the first frame: it does not wait for the box to load. */}
            {currentBoxId != null && (
              <div className="sk-fade-in mb-6">
                <MoveToParentZone isRoot={openBox != null && !openBox.parent_box_id} parentBoxName={parentBoxName} />
              </div>
            )}
            {hasUnacquiredTab ? (
              <Tabs value={activeItemsTab} onValueChange={(v) => setActiveItemsTab(v as "items" | "unacquired")}>
                {/* No top margin: the section must sit where the untabbed one does. */}
                <TabsContent value="items" className="mt-0">
                  <ItemGrid
                    items={visibleItems}
                    loading={contentSkeletonLoading}
                    expectedCount={expectedItemCount}
                    viewKey={itemViewKey}
                    fadeOnMount
                    currentBoxId={currentBoxId}
                    onItemUpdate={refreshCurrentBoxData}
                    headerContent={tabbedItemsHeader}
                    headerMiddle={tagQuickFilter}
                    emptyText={localSearchEmptyText}
                    selectionMode={selectionMode}
                    selectionProps={{
                      selectedIds: selectedItemIds,
                      setSelectedIds: setSelectedItemIds,
                      registerCardRef: registerItemCardRef,
                    }}
                    totalItemCount={liveItemCount}
                    itemCap={itemCap}
                    isPro={liveIsPro}
                    onCapReached={() => setShowItemCapUpsell(true)}
                  />
                </TabsContent>
                <TabsContent value="unacquired" className="mt-0">
                  <ItemGrid
                    items={visibleUnacquiredItems}
                    loading={contentSkeletonLoading}
                    expectedCount={visibleUnacquiredItems.length}
                    viewKey={itemViewKey}
                    fadeOnMount
                    currentBoxId={currentBoxId}
                    onItemUpdate={refreshCurrentBoxData}
                    headerContent={tabbedItemsHeader}
                    headerMiddle={tagQuickFilter}
                    variant="wishlist"
                    addButtonLabel="New Wishlist Item"
                    defaultNewItemMode="wishlist"
                    emptyText={
                      searchQuery.trim()
                        ? "No wishlist items in this box match your search."
                        : 'No wishlist items in this box yet. Click "New Wishlist Item" to add one linked to this box.'
                    }
                    selectionMode={selectionMode}
                    selectionProps={{
                      selectedIds: selectedItemIds,
                      setSelectedIds: setSelectedItemIds,
                      registerCardRef: registerItemCardRef,
                    }}
                    totalItemCount={liveItemCount}
                    itemCap={itemCap}
                    isPro={liveIsPro}
                    onCapReached={() => setShowItemCapUpsell(true)}
                    onMarkAcquired={(item) => setItemToMark(item)}
                  />
                </TabsContent>
              </Tabs>
            ) : (
              <ItemGrid
                items={visibleItems}
                loading={contentSkeletonLoading}
                expectedCount={expectedItemCount}
                viewKey={itemViewKey}
                currentBoxId={currentBoxId}
                onItemUpdate={refreshCurrentBoxData}
                sectionTitle="Items"
                headerMiddle={tagQuickFilter}
                emptyText={localSearchEmptyText}
                selectionMode={selectionMode}
                selectionProps={{
                  selectedIds: selectedItemIds,
                  setSelectedIds: setSelectedItemIds,
                  registerCardRef: registerItemCardRef,
                }}
                totalItemCount={liveItemCount}
                itemCap={itemCap}
                isPro={liveIsPro}
                onCapReached={() => setShowItemCapUpsell(true)}
              />
            )}

            {!loading && currentBoxId == null && ownerSharing?.available && (
              <RootAudiencePanel ownerSharing={ownerSharing} onOwnerSharingChange={handleRootAudienceChange} />
            )}

            <BoxDialog
              open={showEditBoxDialog}
              onOpenChange={(open) => {
                setShowEditBoxDialog(open)
                if (!open) setEditBox(null)
              }}
              box={editBox}
              ownerSharing={ownerSharing}
              parentSharing={
                !editBox
                  ? undefined
                  : !editBox.parent_box_id
                    ? ownerSharing?.available
                      ? ownerSharing.root
                      : undefined
                    : (boxTree?.byId.get(editBox.parent_box_id)?.sharing ??
                      (currentBox?.id === editBox.parent_box_id ? currentBox.sharing : undefined))
              }
              descendantCount={editBox ? (descendantCounts[editBox.id] ?? editBox.descendant_count ?? 0) : 0}
              onSave={(updated) => {
                patchBox(updated.id, {
                  name: updated.name,
                  description: updated.description || undefined,
                  sharing: updated.sharing,
                })
                if (currentBox?.id === updated.id) {
                  setCurrentBox({
                    ...currentBox,
                    name: updated.name,
                    description: updated.description || undefined,
                    sharing: updated.sharing,
                  })
                }
                loadBoxes()
              }}
              onDeleted={(box) => {
                if (currentBoxId === box.id) {
                  setCurrentBoxId(box.parent_box_id ?? null)
                  setCurrentBox(null)
                }
                loadBoxes()
                // Every folder: wishlist items elsewhere may have targeted the deleted boxes.
                loadItems()
                void invalidateStats()
              }}
              // `onSave` reloads every folder's boxes after this, root audience included.
              onOwnerSharingChange={setOwnerSharing}
            />
            <BoxStatsDialog
              boxId={statsBoxId}
              boxName={statsBoxName}
              open={showStatsDialog}
              onOpenChange={setShowStatsDialog}
              ownerId={user.id}
              graphOverlay={initialGraphOverlay}
            />
            <SelectionModeToggle
              selectionMode={selectionMode}
              onEnterSelectionMode={() => setSelectionMode(true)}
              onExitSelectionMode={() => setSelectionMode(false)}
              actionBarVisible={showSelectionBar}
              onSelectAllItems={() => {
                setSelectedItemIds((prev) => {
                  const next = new Set(prev)
                  for (const i of itemsInActiveItemsGrid) {
                    next.add(i.id)
                  }
                  return next
                })
              }}
              onSelectAllBoxes={() => setSelectedBoxIds(new Set(boxes.map((b) => b.id)))}
              itemCount={itemsInActiveItemsGrid.length}
              boxCount={boxes.length}
            />
            {showSelectionBar && (
              <SelectionActionBar
                selectedItems={selectedItems}
                selectedBoxes={selectedBoxes}
                pasteTarget={
                  currentBoxId
                    ? { boxId: currentBoxId, isWishlist: false, preserveItemKindsInBox: true }
                    : { boxId: null, isWishlist: false }
                }
                onDeleteDone={refreshCurrentBoxData}
                onPasteDone={refreshCurrentBoxData}
                onClearSelection={clearSelection}
                onExitSelectionMode={() => setSelectionMode(false)}
                onItemCapReached={() => setShowItemCapUpsell(true)}
                totalItemCount={liveItemCount}
                itemCap={itemCap}
                isPro={liveIsPro}
              />
            )}
            <MarkAcquiredDialog
              item={itemToMark}
              open={!!itemToMark}
              loading={markingAcquired}
              onOpenChange={(open) => !open && setItemToMark(null)}
              onConfirm={handleMarkAsAcquiredConfirm}
            />
            <AgentSuggestionReviewDialog
              key={agentSuggestions.batch?.id ?? "no-agent-suggestions"}
              batch={agentSuggestions.batch}
              open={agentSuggestions.open}
              applying={agentSuggestions.applying}
              error={agentSuggestions.error}
              onOpenChange={agentSuggestions.onOpenChange}
              onPersistReview={agentSuggestions.persistReview}
              onDiscard={agentSuggestions.discardStage}
              onApplyItemEdits={agentSuggestions.applyItemEdits}
              onApplyCreatedItems={agentSuggestions.applyCreatedItems}
              onApplyWishlistPriceEdits={agentSuggestions.applyWishlistPriceEdits}
            />
            <AgentStagingInbox
              batches={agentSuggestions.batches}
              expanded={agentSuggestions.inboxExpanded}
              actionBarVisible={showSelectionBar}
              onExpandedChange={agentSuggestions.setInboxExpanded}
              onReview={agentSuggestions.reviewStage}
              onDiscard={agentSuggestions.discardStage}
            />
            <MarqueeOverlay />
            <UpsellModal open={showItemCapUpsell} onOpenChange={setShowItemCapUpsell} reason="cap_hit" />
          </FolderPrefetchProvider>
        </DndContext>
      </main>
    </>
  )
}
