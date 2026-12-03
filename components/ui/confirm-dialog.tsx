"use client"

import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { toastError } from "@/components/ui/toaster"

/**
 * The confirmation step before an action, in place of `window.confirm()`.
 * Render `<ConfirmDialog>` yourself when the dialog has its own state, or call
 * `useConfirm()` to ask with an `await` from an event handler.
 */

export interface ConfirmOptions {
  title: ReactNode
  description?: ReactNode
  /** Default "Confirm", or "Delete" when `destructive`. */
  confirmLabel?: string
  cancelLabel?: string
  /** Paints the confirm button with the destructive token. */
  destructive?: boolean
}

export interface ConfirmDialogProps extends ConfirmOptions {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * Runs on confirm. The dialog closes when it returns; while a returned promise is
   * pending the buttons are disabled, and if it rejects the dialog stays open and
   * the error is shown as a toast.
   */
  onConfirm: () => void | Promise<void>
}

export function ConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
}: ConfirmDialogProps) {
  const [pending, setPending] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const handleConfirm = async () => {
    setPending(true)
    try {
      await onConfirm()
      onOpenChange(false)
    } catch (error) {
      toastError(error)
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next)
      }}
    >
      <DialogContent
        role="alertdialog"
        className="max-w-md"
        // Radix warns about a dialog with no description unless told there is none on purpose.
        {...(description ? {} : { "aria-describedby": undefined })}
        // Start on the choice that changes nothing, as the browser's confirm() did.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancelRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button ref={cancelRef} variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            {cancelLabel}
          </Button>
          <Button variant={destructive ? "destructive" : "default"} disabled={pending} onClick={handleConfirm}>
            {confirmLabel ?? (destructive ? "Delete" : "Confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Ask for confirmation with an `await`:
 *
 *   const { confirm, dialog } = useConfirm()
 *   if (!(await confirm({ title: "Delete tag?", destructive: true }))) return
 *   ...
 *   return <>{...}{dialog}</>
 *
 * `confirm` resolves true on confirm and false on cancel, Escape or the close
 * button. Asking again while a question is open answers the first one false.
 */
export function useConfirm(): { confirm: (options: ConfirmOptions) => Promise<boolean>; dialog: ReactNode } {
  const [options, setOptions] = useState<ConfirmOptions | null>(null)
  const [open, setOpen] = useState(false)
  const resolver = useRef<((answer: boolean) => void) | null>(null)

  const settle = useCallback((answer: boolean) => {
    resolver.current?.(answer)
    resolver.current = null
    setOpen(false)
  }, [])

  const confirm = useCallback((next: ConfirmOptions) => {
    resolver.current?.(false)
    setOptions(next)
    setOpen(true)
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [])

  // A question still open when the caller unmounts answers "no", so its `await` does not hang.
  useEffect(() => () => resolver.current?.(false), [])

  const dialog = options ? (
    <ConfirmDialog
      {...options}
      open={open}
      onOpenChange={(next) => {
        if (!next) settle(false)
      }}
      onConfirm={() => settle(true)}
    />
  ) : null

  return { confirm, dialog }
}
