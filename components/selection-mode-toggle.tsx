"use client"

import React from "react"
import { Button } from "@/components/ui/button"
import { CheckSquare, X, LayoutGrid, Package } from "lucide-react"
import { cn } from "@/lib/utils"
import { selectionFloatingBottomOffset } from "@/lib/selection-floating-position"

interface SelectionModeToggleProps {
  selectionMode: boolean
  onEnterSelectionMode: () => void
  onExitSelectionMode: () => void
  /** When true, the floating button moves up so it sits above the selection action bar. */
  actionBarVisible?: boolean
  /** Callback to select all items currently on the page. */
  onSelectAllItems?: () => void
  /** Callback to select all boxes currently on the page. */
  onSelectAllBoxes?: () => void
  /** Number of items on the current page (for label). */
  itemCount?: number
  /** Number of boxes on the current page (for label). */
  boxCount?: number
  className?: string
}

/**
 * Floating overlay in the bottom-right: hover to reveal "Select" FAB; in selection mode
 * expands to show "Select all items", "Select all boxes", and "Done". Moves up when the
 * selection action bar is visible.
 */
export function SelectionModeToggle({
  selectionMode,
  onEnterSelectionMode,
  onExitSelectionMode,
  actionBarVisible = false,
  onSelectAllItems,
  onSelectAllBoxes,
  itemCount = 0,
  boxCount = 0,
  className,
}: SelectionModeToggleProps) {
  const bottomOffset = selectionFloatingBottomOffset(actionBarVisible)

  if (selectionMode) {
    return (
      <div className={cn("fixed z-30 flex flex-col items-end", className)} style={{ right: 24, bottom: bottomOffset }}>
        <div className="sk-outline sk-raised-xl min-w-[220px] overflow-hidden rounded-2xl bg-card/95 px-3 py-2.5 backdrop-blur transition-all duration-200">
          <p className="mb-2 text-center text-xs text-muted-foreground">Tap items or boxes to select</p>
          <div className="flex flex-col gap-0.5">
            {typeof onSelectAllItems === "function" && itemCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 justify-start gap-2 rounded-xl text-sm font-normal"
                onClick={onSelectAllItems}
              >
                <LayoutGrid className="h-4 w-4 shrink-0 opacity-70" />
                Select all {itemCount} item{itemCount === 1 ? "" : "s"}
              </Button>
            )}
            {typeof onSelectAllBoxes === "function" && boxCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 justify-start gap-2 rounded-xl text-sm font-normal"
                onClick={onSelectAllBoxes}
              >
                <Package className="h-4 w-4 shrink-0 opacity-70" />
                Select all {boxCount} box{boxCount === 1 ? "" : "es"}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-1.5 h-9 w-full gap-2 rounded-xl"
              onClick={onExitSelectionMode}
            >
              <X className="h-4 w-4 shrink-0" />
              Done
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={cn("fixed z-30 flex flex-col items-end", className)} style={{ right: 24, bottom: bottomOffset }}>
      <Button
        type="button"
        variant="secondary"
        size="icon"
        className={cn(
          "sk-outline sk-raised-lg h-12 w-12 rounded-2xl bg-card/95 backdrop-blur transition-all duration-200",
          "sk-raised-hover-xl hover:scale-105 hover:bg-card",
          "opacity-90 hover:opacity-100"
        )}
        onClick={onEnterSelectionMode}
        aria-label="Enter selection mode"
      >
        <CheckSquare className="h-5 w-5" />
      </Button>
    </div>
  )
}
