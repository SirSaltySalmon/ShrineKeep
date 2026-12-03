"use client"

import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Skeleton } from "boneyard-js/react"
import { ArrowLeft, ChevronLeft, ChevronRight, Filter, X } from "lucide-react"
import { createSupabaseClient } from "@/lib/supabase/client"
import { getSearchBrowserReads } from "@/lib/data/search/client"
import type { Item, Tag } from "@/lib/types"
import { DEFAULT_SEARCH_FILTERS, hasAnySearchFilter, type SearchFiltersState } from "@/lib/types"
import { cn, normalizeItem, sortTagsByColorThenName, buildSearchUrl as buildSearchUrlUtil } from "@/lib/utils"
import AdvancedSearchFilters from "@/components/advanced-search-filters"
import ItemCard from "@/components/item-card"
import ItemDialog from "@/components/item-dialog"
import { SelectionActionBar } from "@/components/selection-action-bar"
import { useCollectionInvalidation } from "@/lib/dashboard/invalidate"
import { useCopiedItem } from "@/lib/copied-item-context"
import { OWNER_CAPABILITIES } from "@/lib/sharing/presentation/capabilities"
import { presentOwnerItem } from "@/lib/sharing/presentation/adapters"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { COLLECTION_ITEM_SKELETON_FIXTURES } from "@/components/boneyard-fixtures"
import { ITEM_GRID_LAYOUT, getCardSkeletonName } from "@/lib/card-density"
import { useCardDensity } from "@/lib/hooks/use-card-density"

const PER_PAGE = 10

function filtersFromSearchParams(searchParams: URLSearchParams): SearchFiltersState {
  return {
    includeTags: searchParams.get("includeTags")?.split(",").filter(Boolean) ?? [],
    excludeTags: searchParams.get("excludeTags")?.split(",").filter(Boolean) ?? [],
    valueMin: searchParams.get("valueMin") ?? "",
    valueMax: searchParams.get("valueMax") ?? "",
    acquisitionMin: searchParams.get("acquisitionMin") ?? "",
    acquisitionMax: searchParams.get("acquisitionMax") ?? "",
    dateFrom: searchParams.get("dateFrom") ?? "",
    dateTo: searchParams.get("dateTo") ?? "",
    tagColors: searchParams.get("tagColors")?.split(",").filter(Boolean) ?? [],
  }
}

interface SearchResultsClientProps {
  user: { id: string } | null
  initialQuery: string
  initialIncludeTags?: string[]
  initialExcludeTags?: string[]
  initialValueMin?: string
  initialValueMax?: string
  initialAcquisitionMin?: string
  initialAcquisitionMax?: string
  initialDateFrom?: string
  initialDateTo?: string
  initialTagColors?: string[]
}

export default function SearchResultsClient({
  user,
  initialQuery,
  initialIncludeTags = [],
  initialExcludeTags = [],
  initialValueMin = "",
  initialValueMax = "",
  initialAcquisitionMin = "",
  initialAcquisitionMax = "",
  initialDateFrom = "",
  initialDateTo = "",
  initialTagColors = [],
}: SearchResultsClientProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createSupabaseClient()
  // Supabase mode: the same direct queries as before. Neo4j mode: /api/data/search and the dashboard tags route.
  const searchReads = useMemo(() => getSearchBrowserReads(supabase), [supabase])
  const { invalidateAll: invalidateCollectionCaches } = useCollectionInvalidation()

  const q = searchParams.get("q") ?? initialQuery
  const [filters, setFilters] = useState<SearchFiltersState>(() => ({
    includeTags: initialIncludeTags,
    excludeTags: initialExcludeTags,
    valueMin: initialValueMin,
    valueMax: initialValueMax,
    acquisitionMin: initialAcquisitionMin,
    acquisitionMax: initialAcquisitionMax,
    dateFrom: initialDateFrom,
    dateTo: initialDateTo,
    tagColors: initialTagColors,
  }))
  const [showFilters, setShowFilters] = useState(false)
  // Same per-device card density as the dashboard grids (the toggle lives there).
  const density = useCardDensity()
  const gridClass = cn(ITEM_GRID_LAYOUT[density].gridClass, "mb-6")

  // Sync filter state from URL when params change (e.g. back/forward)
  useEffect(() => {
    setFilters(filtersFromSearchParams(searchParams))
  }, [searchParams])

  const [items, setItems] = useState<Item[]>([])
  const [loading, setLoading] = useState(true)
  const [userTags, setUserTags] = useState<Tag[]>([])
  const { copiedItemRefs, copiedBoxRefs } = useCopiedItem()
  const [selectedItem, setSelectedItem] = useState<Item | null>(null)
  const [showItemDialog, setShowItemDialog] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const scrollYRef = useRef(0)
  const [pageInputValue, setPageInputValue] = useState("")

  const hasAnyFilter = hasAnySearchFilter(filters)

  const pushFiltersToUrl = useCallback(
    (newFilters: SearchFiltersState, page?: number) => {
      router.push(buildSearchUrlUtil(q, newFilters, page ?? 1), { scroll: false })
    },
    [q, router]
  )

  /** Build search URL with a specific page (keeps current q and filters). */
  const buildPageUrl = useCallback((pageNum: number) => buildSearchUrlUtil(q, filters, pageNum), [q, filters])

  const handleFiltersChange = useCallback((newFilters: SearchFiltersState) => {
    setFilters(newFilters)
  }, [])

  const handleApplyFilters = useCallback(
    (newFilters?: SearchFiltersState) => {
      if (newFilters) setFilters(newFilters)
      pushFiltersToUrl(newFilters ?? filters)
    },
    [filters, pushFiltersToUrl]
  )

  const clearFilters = useCallback(() => {
    setFilters(DEFAULT_SEARCH_FILTERS)
    router.push(buildSearchUrlUtil(q, DEFAULT_SEARCH_FILTERS, 1), { scroll: false })
  }, [q, router])

  useEffect(() => {
    if (!user?.id) {
      setLoading(false)
      return
    }
    scrollYRef.current = typeof window !== "undefined" ? window.scrollY : 0
    setLoading(true)
    searchReads.searchItems(user.id, q).then(
      (data) => {
        let list = (data || []).map(normalizeItem) as unknown as Item[]

        const numValueMin = filters.valueMin !== "" ? parseFloat(filters.valueMin) : null
        const numValueMax = filters.valueMax !== "" ? parseFloat(filters.valueMax) : null
        const numAcqMin = filters.acquisitionMin !== "" ? parseFloat(filters.acquisitionMin) : null
        const numAcqMax = filters.acquisitionMax !== "" ? parseFloat(filters.acquisitionMax) : null

        if (numValueMin != null && !Number.isNaN(numValueMin)) {
          list = list.filter((i) => i.current_value != null && i.current_value >= numValueMin)
        }
        if (numValueMax != null && !Number.isNaN(numValueMax)) {
          list = list.filter((i) => i.current_value != null && i.current_value <= numValueMax)
        }
        if (numAcqMin != null && !Number.isNaN(numAcqMin)) {
          list = list.filter((i) => i.acquisition_price != null && i.acquisition_price >= numAcqMin)
        }
        if (numAcqMax != null && !Number.isNaN(numAcqMax)) {
          list = list.filter((i) => i.acquisition_price != null && i.acquisition_price <= numAcqMax)
        }
        if (filters.dateFrom) {
          list = list.filter((i) => i.acquisition_date != null && i.acquisition_date >= filters.dateFrom)
        }
        if (filters.dateTo) {
          list = list.filter((i) => i.acquisition_date != null && i.acquisition_date <= filters.dateTo)
        }
        if (filters.includeTags.length > 0) {
          const includeSet = new Set(filters.includeTags)
          list = list.filter((i) => i.tags?.some((t) => includeSet.has(t.id)))
        }
        if (filters.excludeTags.length > 0) {
          const excludeSet = new Set(filters.excludeTags)
          list = list.filter((i) => !i.tags?.some((t) => excludeSet.has(t.id)))
        }
        if (filters.tagColors.length > 0) {
          const colorSet = new Set(filters.tagColors)
          list = list.filter((i) => i.tags?.some((t) => colorSet.has((t as Tag).color ?? "")))
        }

        setItems(list)
        setLoading(false)
        const savedY = scrollYRef.current
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (typeof window !== "undefined") window.scrollTo(0, savedY)
          })
        })
      },
      (error) => {
        console.error("Error searching items:", error)
        setItems([])
        setLoading(false)
      }
    )
  }, [
    user?.id,
    q,
    filters.valueMin,
    filters.valueMax,
    filters.acquisitionMin,
    filters.acquisitionMax,
    filters.dateFrom,
    filters.dateTo,
    filters.includeTags.join(","),
    filters.excludeTags.join(","),
    filters.tagColors.join(","),
  ])

  useEffect(() => {
    if (!user?.id) return
    searchReads.listTags(user.id).then((data) => setUserTags(sortTagsByColorThenName(data ?? [])))
  }, [user?.id, searchReads])

  const handleItemClick = (item: Item, e: React.MouseEvent) => {
    if (e.shiftKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (next.has(item.id)) next.delete(item.id)
        else next.add(item.id)
        return next
      })
      return
    }
    setSelectedIds(new Set())
    setSelectedItem(item)
    setShowItemDialog(true)
  }

  const selectedItems = items.filter((i) => selectedIds.has(i.id))

  const handleSave = () => {
    if (!user?.id) return
    // The change can be in any box: the dashboard reads those folders again when next shown.
    void invalidateCollectionCaches()
    setLoading(true)
    searchReads
      .searchItems(user.id, q)
      .then(
        (data) => ({ data, error: null }),
        (error: unknown) => ({ data: null, error })
      )
      .then(({ data, error }) => {
        if (!error) {
          let list = (data || []).map(normalizeItem) as unknown as Item[]
          const numValueMin = filters.valueMin !== "" ? parseFloat(filters.valueMin) : null
          const numValueMax = filters.valueMax !== "" ? parseFloat(filters.valueMax) : null
          const numAcqMin = filters.acquisitionMin !== "" ? parseFloat(filters.acquisitionMin) : null
          const numAcqMax = filters.acquisitionMax !== "" ? parseFloat(filters.acquisitionMax) : null
          if (numValueMin != null && !Number.isNaN(numValueMin))
            list = list.filter((i) => i.current_value != null && i.current_value >= numValueMin)
          if (numValueMax != null && !Number.isNaN(numValueMax))
            list = list.filter((i) => i.current_value != null && i.current_value <= numValueMax)
          if (numAcqMin != null && !Number.isNaN(numAcqMin))
            list = list.filter((i) => i.acquisition_price != null && i.acquisition_price >= numAcqMin)
          if (numAcqMax != null && !Number.isNaN(numAcqMax))
            list = list.filter((i) => i.acquisition_price != null && i.acquisition_price <= numAcqMax)
          if (filters.dateFrom)
            list = list.filter((i) => i.acquisition_date != null && i.acquisition_date >= filters.dateFrom)
          if (filters.dateTo)
            list = list.filter((i) => i.acquisition_date != null && i.acquisition_date <= filters.dateTo)
          if (filters.includeTags.length > 0) {
            const includeSet = new Set(filters.includeTags)
            list = list.filter((i) => i.tags?.some((t) => includeSet.has(t.id)))
          }
          if (filters.excludeTags.length > 0) {
            const excludeSet = new Set(filters.excludeTags)
            list = list.filter((i) => !i.tags?.some((t) => excludeSet.has(t.id)))
          }
          if (filters.tagColors.length > 0) {
            const colorSet = new Set(filters.tagColors)
            list = list.filter((i) => i.tags?.some((t) => colorSet.has((t as Tag).color ?? "")))
          }
          setItems(list)
        }
        setLoading(false)
      })
  }

  const filterCount =
    filters.includeTags.length +
    filters.excludeTags.length +
    filters.tagColors.length +
    (filters.valueMin ? 1 : 0) +
    (filters.valueMax ? 1 : 0) +
    (filters.acquisitionMin ? 1 : 0) +
    (filters.acquisitionMax ? 1 : 0) +
    (filters.dateFrom ? 1 : 0) +
    (filters.dateTo ? 1 : 0)

  const totalItems = items.length
  const totalPages = Math.max(1, Math.ceil(totalItems / PER_PAGE))
  const pageParam = searchParams.get("page")
  const currentPage = Math.min(Math.max(parseInt(pageParam || "1", 10) || 1, 1), totalPages)
  const paginatedItems = items.slice((currentPage - 1) * PER_PAGE, currentPage * PER_PAGE)

  const goToPage = useCallback(
    (pageNum: number) => {
      const p = Math.min(Math.max(1, pageNum), totalPages)
      router.push(buildPageUrl(p), { scroll: false })
      setPageInputValue("")
    },
    [totalPages, buildPageUrl, router]
  )

  return (
    <main className="layout-shrink-visible container mx-auto px-4 py-8">
      <Link
        href="/dashboard"
        className="text-fluid-sm mb-6 inline-flex min-w-0 items-center text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="mr-1 h-4 w-4 shrink-0" />
        Back to Collections
      </Link>
      <div className="mb-4 flex min-w-0 flex-wrap items-center gap-4">
        <h1 className="text-fluid-2xl min-w-0 truncate font-semibold">{q?.trim() ? `Search: "${q}"` : "Search"}</h1>
        <Button variant="outline" size="sm" onClick={() => setShowFilters((v) => !v)}>
          <Filter className="mr-1 h-4 w-4" />
          Filters {hasAnyFilter ? `(${filterCount})` : ""}
        </Button>
        {hasAnyFilter && (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            <X className="mr-1 h-4 w-4" />
            Clear filters
          </Button>
        )}
      </div>

      {showFilters && (
        <AdvancedSearchFilters
          filters={filters}
          userTags={userTags}
          onFiltersChange={handleFiltersChange}
          onApply={handleApplyFilters}
          showClear={hasAnyFilter}
          onClear={clearFilters}
          className="mb-6"
        />
      )}

      <p className="text-fluid-sm mb-4 min-w-0 text-muted-foreground">
        {loading
          ? "Loading..."
          : items.length === 0
            ? "No items match your search."
            : totalPages > 1
              ? `${totalItems} item${totalItems === 1 ? "" : "s"} found (page ${currentPage} of ${totalPages})`
              : `${totalItems} item${totalItems === 1 ? "" : "s"} found`}
      </p>
      {loading ? (
        <div className={gridClass}>
          {COLLECTION_ITEM_SKELETON_FIXTURES.map((item) => (
            <Skeleton
              key={item.id}
              name={getCardSkeletonName("search-results-card", density)}
              loading
              animate="shimmer"
              color="hsl(var(--muted))"
              darkColor="hsl(var(--muted))"
              fallback={
                <div className="sk-outline animate-pulse overflow-hidden rounded-lg bg-card">
                  <div className={cn("bg-muted", density === "compact" ? "h-24" : "h-48")} />
                  <div className="space-y-3 p-4">
                    <div className="h-5 w-2/3 rounded-md bg-muted" />
                    <div className="h-4 w-5/6 rounded-md bg-muted" />
                    <div className="h-4 w-1/2 rounded-md bg-muted" />
                  </div>
                </div>
              }
              fixture={
                <ItemCard
                  item={presentOwnerItem(item)}
                  variant="collection"
                  capabilities={OWNER_CAPABILITIES}
                  density={density}
                  onClick={() => {}}
                />
              }
            >
              <ItemCard
                item={presentOwnerItem(item)}
                variant="collection"
                capabilities={OWNER_CAPABILITIES}
                density={density}
                onClick={() => {}}
              />
            </Skeleton>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="text-fluid-sm min-w-0 py-12 text-center text-muted-foreground">No items match your search.</div>
      ) : (
        <>
          <div className={gridClass}>
            {paginatedItems.map((item) => (
              <ItemCard
                key={item.id}
                item={presentOwnerItem(item)}
                variant="collection"
                capabilities={OWNER_CAPABILITIES}
                density={density}
                selected={selectedIds.has(item.id)}
                onClick={(_, event) => handleItemClick(item, event)}
              />
            ))}
          </div>
          {totalPages > 1 && (
            <nav
              className="sk-rule-t flex min-w-0 flex-wrap items-center justify-center gap-3 py-4"
              aria-label="Pagination"
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => goToPage(currentPage - 1)}
                disabled={currentPage <= 1}
                className="shrink-0"
              >
                <ChevronLeft className="mr-1 h-4 w-4" />
                Previous
              </Button>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-fluid-sm text-muted-foreground">Page</span>
                <Input
                  type="number"
                  min={1}
                  max={totalPages}
                  value={pageInputValue !== "" ? pageInputValue : String(currentPage)}
                  onChange={(e) => setPageInputValue(e.target.value.replace(/[^0-9]/g, ""))}
                  onBlur={() => {
                    const n = parseInt(pageInputValue, 10)
                    if (!Number.isNaN(n)) goToPage(n)
                    else setPageInputValue("")
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const n = parseInt(pageInputValue, 10)
                      if (!Number.isNaN(n)) goToPage(n)
                      setPageInputValue("")
                    }
                  }}
                  className="text-fluid-sm w-14 text-center"
                  aria-label="Page number"
                />
                <span className="text-fluid-sm text-muted-foreground">of {totalPages}</span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => goToPage(currentPage + 1)}
                disabled={currentPage >= totalPages}
                className="shrink-0"
              >
                Next
                <ChevronRight className="ml-1 h-4 w-4" />
              </Button>
            </nav>
          )}
        </>
      )}
      {(selectedItems.length > 0 || !!copiedItemRefs?.itemIds?.length || !!copiedBoxRefs?.rootBoxIds?.length) && (
        <SelectionActionBar
          selectedItems={selectedItems}
          pasteTarget={selectedItems[0] ? { boxId: selectedItems[0].box_id ?? null, isWishlist: false } : null}
          onDeleteDone={handleSave}
          onPasteDone={handleSave}
          onClearSelection={() => setSelectedIds(new Set())}
        />
      )}
      <ItemDialog
        open={showItemDialog}
        onOpenChange={setShowItemDialog}
        item={selectedItem}
        isNew={false}
        boxId={selectedItem?.box_id ?? null}
        onSave={handleSave}
      />
    </main>
  )
}
