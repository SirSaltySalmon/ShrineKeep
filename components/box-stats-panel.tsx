"use client"

import { useState } from "react"
import { Skeleton } from "boneyard-js/react"
import panelBones from "@/app/bones/box-stats-panel.bones.json"
import { Button } from "@/components/ui/button"
import { ChevronDown, ChevronUp, Loader2 } from "lucide-react"
import { useBoxStats } from "@/lib/hooks/use-box-stats"
import { BoxStatsSummary, BoxStatsCharts } from "@/components/box-stats-content"
import { DateRangeFilter } from "@/components/date-range-filter"
import type { BoneyardBoxStatsFixture } from "@/components/boneyard-stats-fixtures"
import { LOADED_FADE_CLASS, useSeenLoading } from "@/lib/hooks/use-seen-loading"
import { useFadeOnChange } from "@/lib/hooks/use-fade-on-change"
import { cn } from "@/lib/utils"

interface BoxStatsPanelProps {
  boxId: string
  boxName: string
  /** The signed-in owner. Unused with `previewData`. */
  ownerId?: string
  graphOverlay?: boolean
  captureSkeleton?: boolean
  previewData?: BoneyardBoxStatsFixture
}

export default function BoxStatsPanel({
  boxId,
  boxName,
  ownerId,
  graphOverlay = true,
  captureSkeleton = false,
  previewData,
}: BoxStatsPanelProps) {
  const [expanded, setExpanded] = useState(false)
  const [fromDate, setFromDate] = useState("")
  const [toDate, setToDate] = useState("")
  const {
    currentValue,
    totalAcquisition,
    profit,
    valueChartData,
    acquisitionChartData,
    loading,
    isRefreshing,
  } = useBoxStats(boxId, {
    enabled: previewData == null,
    ownerId,
    fromDate: fromDate || undefined,
    toDate: toDate || undefined,
  })

  const currentValueDisplay = previewData?.currentValue ?? currentValue
  const totalAcquisitionDisplay = previewData?.totalAcquisition ?? totalAcquisition
  const profitDisplay = currentValueDisplay - totalAcquisitionDisplay
  const valueChartDataDisplay = previewData?.valueChartData ?? valueChartData
  const acquisitionChartDataDisplay = previewData?.acquisitionChartData ?? acquisitionChartData
  const isRefreshingDisplay = previewData ? false : isRefreshing

  const panelLoading = loading || captureSkeleton
  const seenLoading = useSeenLoading(panelLoading)
  // The charts of another box, or of another date range, fade in like the figures above them.
  const chartsRef = useFadeOnChange<HTMLDivElement>(`${boxId}:${fromDate}:${toDate}`)

  const panelContent = (
    <div
      className={cn(
        "rounded-lg sk-outline bg-card mb-6 overflow-visible min-w-0",
        seenLoading && !panelLoading && LOADED_FADE_CLASS
      )}
    >
      <div className="p-4 layout-shrink-visible">
        <div className="flex flex-wrap items-center justify-between gap-4 min-w-0">
          <div className="flex flex-wrap items-center gap-4 sm:gap-6 min-w-0 overflow-x-auto overflow-y-hidden">
            <BoxStatsSummary
              currentValue={currentValueDisplay}
              totalAcquisition={totalAcquisitionDisplay}
              profit={profitDisplay}
              variant="inline"
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((e) => !e)}
            className="shrink-0"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-4 w-4 mr-1" />
                Collapse
              </>
            ) : (
              <>
                <ChevronDown className="h-4 w-4 mr-1" />
                Expand
              </>
            )}
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="sk-rule-t bg-light-muted px-4 py-4 space-y-4">
          <DateRangeFilter
            fromDate={fromDate}
            toDate={toDate}
            onApplyRange={(from, to) => {
              setFromDate(from)
              setToDate(to)
            }}
            onReset={() => {
              setFromDate("")
              setToDate("")
            }}
          />
          {isRefreshingDisplay && (
            <p
              className="flex items-center gap-2 text-fluid-xs text-muted-foreground min-h-[1.25rem]"
              aria-live="polite"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden />
              Updating…
            </p>
          )}
          <div ref={chartsRef}>
            <BoxStatsCharts
              valueChartData={valueChartDataDisplay}
              acquisitionChartData={acquisitionChartDataDisplay}
              graphOverlay={graphOverlay}
              fromDate={fromDate || undefined}
              toDate={toDate || undefined}
            />
          </div>
        </div>
      )}
    </div>
  )

  return (
    <Skeleton
      name="box-stats-panel"
      initialBones={panelBones as any}
      loading={panelLoading}
      animate="shimmer"
      color="hsl(var(--muted))"
      darkColor="hsl(var(--muted))"
      fixture={panelContent}
    >
      {panelContent}
    </Skeleton>
  )
}
