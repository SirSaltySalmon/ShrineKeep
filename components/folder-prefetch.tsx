"use client"

import * as React from "react"
import { BOX_SKELETON_FIXTURES } from "@/components/boneyard-fixtures"

/**
 * Prefetch on intent: resting the mouse on a box card or a breadcrumb, or moving keyboard focus
 * to one, reads that folder ahead of the click, so opening it shows data instead of skeletons.
 *
 * The dashboard provides `{ prefetch, enabled }`. Anywhere without a provider (the boneyard
 * previews) the handlers do nothing; the box picker's crumbs are plain buttons without them.
 */

/** How long the mouse or keyboard focus has to stay on a target before its folder is read. */
export const INTENT_DWELL_MS = 100

/** Ids of the fixture cards the grid shows while loading. They are not real boxes. */
const SKELETON_BOX_IDS: ReadonlySet<string> = new Set(BOX_SKELETON_FIXTURES.map((box) => box.id))

export interface FolderPrefetchContextValue {
  /** Reads one folder's data (`null` for the top level) into the query cache. */
  prefetch: (boxId: string | null) => void
  /** False in selection mode, where a click selects rather than opens. */
  enabled: boolean
}

const FolderPrefetchContext = React.createContext<FolderPrefetchContextValue | null>(null)

export function FolderPrefetchProvider({
  prefetch,
  enabled,
  children,
}: FolderPrefetchContextValue & { children: React.ReactNode }) {
  const value = React.useMemo(() => ({ prefetch, enabled }), [prefetch, enabled])
  return <FolderPrefetchContext.Provider value={value}>{children}</FolderPrefetchContext.Provider>
}

/** What started a possible intent: the pointer entering, or focus arriving. */
export type IntentTrigger =
  | { kind: "pointer"; pointerType: string; buttons: number }
  | { kind: "focus"; focusVisible: boolean }

export interface IntentState {
  /** The folder the target opens (`null` for the top level). */
  boxId: string | null
  /** A provider is present and not disabled. */
  enabled: boolean
  /** A drag is in progress on the dashboard. */
  dragActive: boolean
}

/**
 * Whether an event should start the dwell timer. Only a mouse with no button held counts as
 * pointer intent: touch and pen have no hover, and a held button means a drag or a selection
 * marquee passing over the target. Only keyboard focus (`:focus-visible`) counts as focus intent,
 * since a click focuses the card on its way to opening it.
 */
export function shouldStartIntent(trigger: IntentTrigger, state: IntentState): boolean {
  if (!state.enabled || state.dragActive) return false
  if (state.boxId !== null && SKELETON_BOX_IDS.has(state.boxId)) return false
  if (trigger.kind === "pointer") return trigger.pointerType === "mouse" && trigger.buttons === 0
  return trigger.focusVisible
}

export interface IntentTimer {
  /** Starts a dwell that runs `onFire` at its end, unless one is already running. */
  start: (onFire: () => void) => void
  /** Stops a running dwell without firing it. */
  cancel: () => void
}

/** A one-shot dwell timer: `start(onFire)` runs it `delayMs` later unless `cancel` comes first. */
export function createIntentTimer(delayMs: number = INTENT_DWELL_MS): IntentTimer {
  let handle: ReturnType<typeof setTimeout> | null = null
  return {
    start(onFire) {
      if (handle !== null) return
      handle = setTimeout(() => {
        handle = null
        onFire()
      }, delayMs)
    },
    cancel() {
      if (handle === null) return
      clearTimeout(handle)
      handle = null
    },
  }
}

function isFocusVisible(el: Element): boolean {
  try {
    return el.matches(":focus-visible")
  } catch {
    // A browser without `:focus-visible` cannot tell keyboard focus apart; read nothing.
    return false
  }
}

export interface FolderIntentHandlers<T extends Element> {
  onPointerEnter: (e: React.PointerEvent<T>) => void
  onPointerLeave: (e: React.PointerEvent<T>) => void
  onFocus: (e: React.FocusEvent<T>) => void
  onBlur: (e: React.FocusEvent<T>) => void
}

/**
 * Handlers that prefetch `boxId`'s folder after a mouse dwell or keyboard focus of
 * `INTENT_DWELL_MS`. Leaving, blurring, a drag starting and unmounting all cancel it, and the
 * conditions are checked again when the timer fires.
 */
export function useFolderIntent<T extends Element = HTMLElement>(
  boxId: string | null,
  options: { dragActive?: boolean } = {},
): FolderIntentHandlers<T> {
  const context = React.useContext(FolderPrefetchContext)
  const dragActive = Boolean(options.dragActive)
  const enabled = Boolean(context?.enabled)

  // Handlers and the timer read the latest values here, so they keep one identity per mount.
  const latest = React.useRef({ context, boxId, dragActive })
  React.useEffect(() => {
    latest.current = { context, boxId, dragActive }
  }, [context, boxId, dragActive])

  const [timer] = React.useState(() => createIntentTimer())

  React.useEffect(() => () => timer.cancel(), [timer])

  // A drag that starts during the dwell, or the provider switching off, ends the intent.
  React.useEffect(() => {
    if (dragActive || !enabled) timer.cancel()
  }, [dragActive, enabled, timer])
  // A different target is a different intent.
  React.useEffect(() => () => timer.cancel(), [boxId, timer])

  return React.useMemo<FolderIntentHandlers<T>>(() => {
    const stateOf = (): IntentState => ({
      boxId: latest.current.boxId,
      enabled: Boolean(latest.current.context?.enabled),
      dragActive: latest.current.dragActive,
    })
    // The conditions may have changed during the dwell, so they are checked again here.
    const fire = () => {
      const { context: current, boxId: target, dragActive: dragging } = latest.current
      if (!current?.enabled || dragging) return
      current.prefetch(target)
    }
    return {
      onPointerEnter: (e) => {
        if (shouldStartIntent({ kind: "pointer", pointerType: e.pointerType, buttons: e.buttons }, stateOf())) {
          timer.start(fire)
        }
      },
      onPointerLeave: () => timer.cancel(),
      onFocus: (e) => {
        if (e.target !== e.currentTarget) return
        if (shouldStartIntent({ kind: "focus", focusVisible: isFocusVisible(e.currentTarget) }, stateOf())) {
          timer.start(fire)
        }
      },
      onBlur: (e) => {
        if (e.target === e.currentTarget) timer.cancel()
      },
    }
  }, [timer])
}
