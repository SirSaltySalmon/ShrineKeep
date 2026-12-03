"use client"

import { useEffect, useState } from "react"
import { createSupabaseClient } from "@/lib/supabase/client"
import { loadBoxPickerLevel } from "@/lib/data/boxes/client"
import type { Box } from "@/lib/types"
import Breadcrumbs from "@/components/breadcrumbs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

interface BoxPickerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialBoxId: string | null
  onConfirm: (boxId: string | null) => void
}

export default function BoxPickerDialog({ open, onOpenChange, initialBoxId, onConfirm }: BoxPickerDialogProps) {
  const supabase = createSupabaseClient()
  const [currentBoxId, setCurrentBoxId] = useState<string | null>(initialBoxId)
  const [currentBox, setCurrentBox] = useState<Box | null>(null)
  const [childBoxes, setChildBoxes] = useState<Box[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    setCurrentBoxId(initialBoxId)
  }, [initialBoxId, open])

  useEffect(() => {
    if (!open) return

    const loadChildren = async () => {
      setLoading(true)
      try {
        const level = await loadBoxPickerLevel(supabase, currentBoxId)
        if (!level) return
        setCurrentBox(level.currentBox)
        setChildBoxes(level.childBoxes)
      } catch (error) {
        console.error("Error loading boxes for picker:", error)
        setChildBoxes([])
        setCurrentBox(null)
      } finally {
        setLoading(false)
      }
    }

    loadChildren()
  }, [currentBoxId, open, supabase])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="min-w-0 sm:max-w-[720px]">
        <DialogHeader className="min-w-0">
          <DialogTitle>Select Collection Box</DialogTitle>
          <DialogDescription>
            Navigate boxes like the dashboard. The selected box is the folder you are currently in.
          </DialogDescription>
        </DialogHeader>
        <div className="layout-shrink-visible space-y-4 py-2">
          <Breadcrumbs currentBoxId={currentBoxId} onBoxClick={(box) => setCurrentBoxId(box?.id ?? null)} />
          <div className="sk-outline text-fluid-sm rounded-md bg-muted/40 p-3">
            Selected box: <span className="font-medium">{currentBox?.name ?? "None (root wishlist)"}</span>
          </div>
          <div className="grid max-h-[360px] grid-cols-1 gap-3 overflow-y-auto pr-1 md:grid-cols-2">
            {loading && <div className="text-fluid-sm col-span-full text-muted-foreground">Loading boxes...</div>}
            {!loading && childBoxes.length === 0 && (
              <div className="text-fluid-sm col-span-full text-muted-foreground">No child boxes here.</div>
            )}
            {!loading &&
              childBoxes.map((box) => (
                <Card
                  key={box.id}
                  role="button"
                  tabIndex={0}
                  className="cursor-pointer transition-colors hover:border-primary/50"
                  onClick={() => setCurrentBoxId(box.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setCurrentBoxId(box.id)
                  }}
                >
                  <CardHeader className="pb-2">
                    <CardTitle className="text-fluid-base truncate">{box.name}</CardTitle>
                  </CardHeader>
                  {box.description && (
                    <CardContent className="text-fluid-sm line-clamp-2 pt-0 text-muted-foreground">
                      {box.description}
                    </CardContent>
                  )}
                </Card>
              ))}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="outline" onClick={() => setCurrentBoxId(null)}>
            Clear Association
          </Button>
          <Button
            onClick={() => {
              onConfirm(currentBoxId)
              onOpenChange(false)
            }}
          >
            OK
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
