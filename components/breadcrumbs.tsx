"use client"

import { useEffect, useState } from "react"
import { useDroppable } from "@dnd-kit/core"
import { createSupabaseClient } from "@/lib/supabase/client"
import { getClientDataBackend } from "@/lib/data/backend"
import { fetchBoxPath, loadBoxPathFromSupabase } from "@/lib/data/dashboard/client"
import { Box } from "@/lib/types"
import { cn } from "@/lib/utils"
import { ChevronRight, Home } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BREADCRUMB_BOX_DROP_ID_PREFIX, isBoxDropBlocked } from "@/lib/dashboard-drop-targets"
import { useFadeOnChange } from "@/lib/hooks/use-fade-on-change"
import { useFolderIntent } from "@/components/folder-prefetch"

export const BREADCRUMB_ROOT_DROP_ID = "breadcrumb-root"

/** Dashed outline on a crumb that would accept the drag in progress; the "is over" ring is the stronger state. */
const CRUMB_DROP_CUE_CLASS = "outline-dashed outline-1 outline-primary/60"
const CRUMB_OVER_CLASS = "bg-primary/10 ring-2 ring-primary/40 ring-offset-2 ring-offset-background"

export function getBreadcrumbBoxDropId(boxId: string) {
  return BREADCRUMB_BOX_DROP_ID_PREFIX + boxId
}

interface BreadcrumbsProps {
  currentBoxId: string | null
  onBoxClick: (box: Box | null) => void
  /** When true, crumbs are drop targets (must be inside DndContext). */
  enableDropTargets?: boolean
  /** Active draggable id from DndContext (for disabling invalid crumbs). */
  activeDragId?: string | null
  /** Selected box ids when dragging boxes (avoid dropping onto a box being moved). */
  selectedBoxIds?: ReadonlySet<string>
  /**
   * Called with the root-first chain of boxes down to `currentBoxId` each time it is loaded.
   * Pass a stable function (a state setter, `useCallback`): a new one reloads the chain.
   */
  onPathChange?: (path: Box[]) => void
  /**
   * The root-first chain down to `currentBoxId`, when the caller already has it
   * (the dashboard's box tree). The crumbs render from it at once and nothing is
   * loaded; `onPathChange` is not called. Without it the chain is loaded here.
   */
  path?: Box[]
}

/**
 * A droppable crumb's button. Resting the mouse on it, or tabbing to it, reads that folder ahead
 * of the click (`null` for the top level); it does nothing outside the dashboard's prefetch
 * provider. Only the dashboard's droppable crumbs use it: the plain ones (the box picker, and the
 * dashboard while a folder loads) and the crumb of the folder already open never prefetch.
 */
function CrumbButton({
  folderId,
  dragActive = false,
  ...props
}: React.ComponentProps<typeof Button> & { folderId: string | null; dragActive?: boolean }) {
  const intentHandlers = useFolderIntent<HTMLButtonElement>(folderId, { dragActive })
  return <Button {...props} {...intentHandlers} />
}

function DroppableHomeCrumb({
  onNavigate,
  dropDisabled,
  dragActive,
}: {
  onNavigate: () => void
  /** When already at root, home is not a move target. */
  dropDisabled: boolean
  /** Prevent accidental navigation click while an active drag is in progress. */
  dragActive: boolean
}) {
  const { isOver, setNodeRef } = useDroppable({
    id: BREADCRUMB_ROOT_DROP_ID,
    data: { type: "breadcrumb", targetBoxId: null as string | null },
    disabled: dropDisabled,
  })

  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex min-h-11 min-w-11 items-center justify-center rounded-md p-2 transition-colors shrink-0 touch-none",
        dragActive && !dropDisabled && !isOver && CRUMB_DROP_CUE_CLASS,
        isOver && CRUMB_OVER_CLASS
      )}
    >
      <CrumbButton
        folderId={null}
        dragActive={dragActive}
        variant="ghost"
        size="sm"
        type="button"
        onClick={() => {
          if (dragActive) return
          onNavigate()
        }}
        className={cn("h-8 shrink-0", isOver && "text-primary")}
      >
        <Home className="h-4 w-4" />
      </CrumbButton>
    </div>
  )
}

function DroppableBoxCrumb({
  box,
  onNavigate,
  activeDragId,
  selectedBoxIds,
  isLast = false,
}: {
  box: Box
  onNavigate: () => void
  activeDragId: string | null
  selectedBoxIds: ReadonlySet<string>
  isLast?: boolean
}) {
  const dropId = getBreadcrumbBoxDropId(box.id)
  // The box being dragged, or (for box drags) any selected box, is not a move target.
  const dropDisabled = isBoxDropBlocked(activeDragId, box.id, selectedBoxIds.has(box.id))
  const dragActive = activeDragId != null

  const { isOver, setNodeRef } = useDroppable({
    id: dropId,
    data: { type: "breadcrumb", targetBoxId: box.id },
    disabled: dropDisabled,
  })

  return (
    <div className={cn("flex items-center layout-shrink-visible min-w-0", isLast && "flex-1")}>
      <div
        ref={setNodeRef}
        className={cn(
          "flex min-h-11 min-w-0 max-w-full items-center rounded-md px-2 py-1 transition-colors touch-none",
          dragActive && !dropDisabled && !isOver && CRUMB_DROP_CUE_CLASS,
          isOver && CRUMB_OVER_CLASS
        )}
      >
        <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
        <CrumbButton
          folderId={box.id}
          dragActive={dragActive}
          variant="ghost"
          size="sm"
          type="button"
          onClick={() => {
            if (dragActive) return
            onNavigate()
          }}
          className={cn(
            "h-8 min-w-0 max-w-full overflow-hidden",
            isOver && "text-primary"
          )}
        >
          <span className="block min-w-0 truncate-line text-left">{box.name}</span>
        </CrumbButton>
      </div>
    </div>
  )
}

export default function Breadcrumbs({
  currentBoxId,
  onBoxClick,
  enableDropTargets = false,
  activeDragId = null,
  selectedBoxIds = new Set(),
  onPathChange,
  path: givenPath,
}: BreadcrumbsProps) {
  const [loadedPath, setPath] = useState<Box[]>([])
  const pathGiven = givenPath !== undefined
  const path = givenPath ?? loadedPath
  const dragActive = activeDragId != null
  // The chain arrives after the view does. It fades in as a whole when it is a different chain;
  // a crumb that only switches between its droppable and plain forms does not.
  const crumbsRef = useFadeOnChange<HTMLDivElement>(path.map((box) => box.id).join("/"))

  useEffect(() => {
    // The caller has the chain: nothing to load.
    if (pathGiven) return
    // In supabase mode the chain is one request per level. Navigating again before it finishes must not let
    // this (older) load overwrite the newer one.
    let cancelled = false

    const loadPath = async () => {
      let boxes: Box[] | null
      if (getClientDataBackend() === "neo4j") {
        // One route call: the whole chain from one graph traversal.
        boxes = await fetchBoxPath(currentBoxId).catch(() => [] as Box[])
      } else {
        boxes = await loadBoxPathFromSupabase(createSupabaseClient(), currentBoxId, () => cancelled)
      }
      if (cancelled || boxes === null) return

      setPath(boxes)
      onPathChange?.(boxes)
    }

    void loadPath()
    return () => {
      cancelled = true
    }
  }, [currentBoxId, onPathChange, pathGiven])

  return (
    <nav className="flex items-center space-x-2 text-fluid-sm layout-shrink-visible">
      {enableDropTargets ? (
        <DroppableHomeCrumb
          onNavigate={() => onBoxClick(null)}
          dropDisabled={!currentBoxId}
          dragActive={dragActive}
        />
      ) : (
        <div className="flex min-h-11 min-w-11 items-center justify-center rounded-md p-2 shrink-0 touch-none">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            onClick={() => onBoxClick(null)}
            className="h-8 shrink-0"
          >
            <Home className="h-4 w-4" />
          </Button>
        </div>
      )}
      <div ref={crumbsRef} className="flex min-w-0 flex-1 items-center space-x-2">
      {path.map((box, index) => {
        const isLast = index === path.length - 1
        if (enableDropTargets && isLast) {
          return (
            <div
              key={box.id}
              className={cn(
                "flex items-center layout-shrink-visible min-w-0 flex-1"
              )}
            >
              <div className="flex min-h-11 min-w-0 max-w-full items-center rounded-md px-2 py-1 touch-none">
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => {
                    if (dragActive) return
                    onBoxClick(box)
                  }}
                  className="h-8 min-w-0 max-w-full overflow-hidden"
                >
                  <span className="block min-w-0 truncate-line text-left">
                    {box.name}
                  </span>
                </Button>
              </div>
            </div>
          )
        }
        if (enableDropTargets) {
          return (
            <DroppableBoxCrumb
              key={box.id}
              box={box}
              onNavigate={() => onBoxClick(box)}
              activeDragId={activeDragId}
              selectedBoxIds={selectedBoxIds}
              isLast={isLast}
            />
          )
        }
        return (
          <div
            key={box.id}
            className={cn(
              "flex items-center layout-shrink-visible",
              isLast && "min-w-0 flex-1"
            )}
          >
            <div className="flex min-h-11 min-w-0 max-w-full items-center rounded-md px-2 py-1 touch-none">
              <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => onBoxClick(box)}
                className="h-8 min-w-0 max-w-full overflow-hidden"
              >
                <span className="block min-w-0 truncate-line text-left">
                  {box.name}
                </span>
              </Button>
            </div>
          </div>
        )
      })}
      </div>
    </nav>
  )
}
