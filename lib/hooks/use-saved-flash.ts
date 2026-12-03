"use client"

import { useCallback, useEffect, useRef, useState } from "react"

/** How long a "Saved" confirmation stays up, unless the caller picks another duration. */
export const SAVED_FLASH_MS = 3000

/**
 * A flag that turns on when `flash()` is called and off again `durationMs` later,
 * for "Saved" confirmations. Calling `flash()` again restarts the timer, `reset()`
 * hides it at once, and the timer is cleared on unmount.
 */
export function useSavedFlash(durationMs: number = SAVED_FLASH_MS): {
  saved: boolean
  flash: () => void
  reset: () => void
} {
  const [saved, setSaved] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clear = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const flash = useCallback(() => {
    clear()
    setSaved(true)
    timer.current = setTimeout(() => {
      timer.current = null
      setSaved(false)
    }, durationMs)
  }, [clear, durationMs])

  const reset = useCallback(() => {
    clear()
    setSaved(false)
  }, [clear])

  useEffect(() => clear, [clear])

  return { saved, flash, reset }
}
