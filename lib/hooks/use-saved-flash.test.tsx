import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SAVED_FLASH_MS, useSavedFlash } from "./use-saved-flash"

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("useSavedFlash", () => {
  it("is off until flashed, then turns off after three seconds", () => {
    const { result } = renderHook(() => useSavedFlash())
    expect(result.current.saved).toBe(false)

    act(() => result.current.flash())
    expect(result.current.saved).toBe(true)

    act(() => vi.advanceTimersByTime(SAVED_FLASH_MS - 1))
    expect(result.current.saved).toBe(true)
    act(() => vi.advanceTimersByTime(1))
    expect(result.current.saved).toBe(false)
  })

  it("restarts the timer when flashed again", () => {
    const { result } = renderHook(() => useSavedFlash(1000))
    act(() => result.current.flash())
    act(() => vi.advanceTimersByTime(800))
    act(() => result.current.flash())
    act(() => vi.advanceTimersByTime(800))
    expect(result.current.saved).toBe(true)
    act(() => vi.advanceTimersByTime(200))
    expect(result.current.saved).toBe(false)
  })

  it("hides at once on reset", () => {
    const { result } = renderHook(() => useSavedFlash())
    act(() => result.current.flash())
    act(() => result.current.reset())
    expect(result.current.saved).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears its timer on unmount", () => {
    const { result, unmount } = renderHook(() => useSavedFlash())
    act(() => result.current.flash())
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
