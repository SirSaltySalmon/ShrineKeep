"use client"

import type { ReactNode } from "react"
import { useSyncExternalStore } from "react"

import {
  Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  type ToastVariant,
} from "@/components/ui/toast"
import { errorMessage } from "@/lib/http/client"

/**
 * Non-blocking feedback in place of `alert()`. Call `toast()` (or `toastError()`)
 * from anywhere in client code; the `<Toaster />` in the root layout draws it.
 */

export interface ToastOptions {
  title: ReactNode
  description?: ReactNode
  variant?: ToastVariant
  /** Milliseconds before it closes by itself. Default 5 s, or 8 s for `destructive`. */
  duration?: number
  /** One button inside the toast; `altText` tells screen-reader users how else to do it. */
  action?: { label: string; altText: string; onClick: () => void }
}

interface ToastEntry extends ToastOptions {
  id: number
  open: boolean
}

const MAX_TOASTS = 3
/** Long enough for the close animation before the entry is dropped. */
const REMOVE_DELAY_MS = 200
const DEFAULT_DURATION_MS = 5000
const DESTRUCTIVE_DURATION_MS = 8000

let entries: ToastEntry[] = []
let nextId = 1
const listeners = new Set<() => void>()
const EMPTY: ToastEntry[] = []

function setEntries(next: ToastEntry[]) {
  entries = next
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Close a toast; it is removed once its close animation has had time to run. */
export function dismissToast(id: number) {
  if (!entries.some((entry) => entry.id === id && entry.open)) return
  setEntries(entries.map((entry) => (entry.id === id ? { ...entry, open: false } : entry)))
  setTimeout(() => setEntries(entries.filter((entry) => entry.id !== id)), REMOVE_DELAY_MS)
}

/** Close every toast at once. */
export function dismissAllToasts() {
  entries.filter((entry) => entry.open).forEach((entry) => dismissToast(entry.id))
}

/** Show a toast. Only the newest {@link MAX_TOASTS} stay on screen. */
export function toast(options: ToastOptions): { id: number; dismiss: () => void } {
  const id = nextId++
  // Count only toasts still on screen: one that is closing is already on its way out.
  const open = entries.filter((entry) => entry.open)
  open.slice(0, Math.max(0, open.length + 1 - MAX_TOASTS)).forEach((entry) => dismissToast(entry.id))
  setEntries([...entries, { ...options, id, open: true }])
  return { id, dismiss: () => dismissToast(id) }
}

/** Show a failure: the error's message, or `fallback` when it has none. */
export function toastError(error: unknown, fallback?: string): { id: number; dismiss: () => void } {
  return toast({ title: errorMessage(error, fallback), variant: "destructive" })
}

function durationFor(entry: ToastEntry): number {
  if (entry.duration !== undefined) return entry.duration
  return entry.variant === "destructive" ? DESTRUCTIVE_DURATION_MS : DEFAULT_DURATION_MS
}

/** Draws the queued toasts. Mounted once, in `app/layout.tsx`. */
export function Toaster() {
  const current = useSyncExternalStore(
    subscribe,
    () => entries,
    () => EMPTY
  )

  return (
    <ToastProvider>
      {current.map((entry) => (
        <Toast
          key={entry.id}
          open={entry.open}
          onOpenChange={(open) => {
            if (!open) dismissToast(entry.id)
          }}
          duration={durationFor(entry)}
          variant={entry.variant}
          // Errors interrupt screen readers, as the alert they replace did; the rest wait their turn.
          type={entry.variant === "destructive" ? "foreground" : "background"}
        >
          <div className="grid min-w-0 gap-1">
            <ToastTitle>{entry.title}</ToastTitle>
            {entry.description ? <ToastDescription>{entry.description}</ToastDescription> : null}
          </div>
          {entry.action ? (
            <ToastAction altText={entry.action.altText} onClick={entry.action.onClick}>
              {entry.action.label}
            </ToastAction>
          ) : null}
          <ToastClose />
        </Toast>
      ))}
      <ToastViewport />
    </ToastProvider>
  )
}
