import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BOX_SKELETON_FIXTURES } from "@/components/boneyard-fixtures"
import {
  INTENT_DWELL_MS,
  createIntentTimer,
  shouldStartIntent,
  type IntentState,
} from "./folder-prefetch"

const ready: IntentState = { boxId: "b1", enabled: true, dragActive: false }
const mouse = { kind: "pointer" as const, pointerType: "mouse", buttons: 0 }

describe("shouldStartIntent", () => {
  it("starts on a resting mouse and on keyboard focus", () => {
    expect(INTENT_DWELL_MS).toBe(100)
    expect(shouldStartIntent(mouse, ready)).toBe(true)
    expect(shouldStartIntent({ kind: "focus", focusVisible: true }, ready)).toBe(true)
    expect(shouldStartIntent(mouse, { ...ready, boxId: null })).toBe(true)
  })

  it("ignores touch, pen and a held button", () => {
    expect(shouldStartIntent({ ...mouse, pointerType: "touch" }, ready)).toBe(false)
    expect(shouldStartIntent({ ...mouse, pointerType: "pen" }, ready)).toBe(false)
    expect(shouldStartIntent({ ...mouse, buttons: 1 }, ready)).toBe(false)
  })

  it("ignores focus that came from a pointer", () => {
    expect(shouldStartIntent({ kind: "focus", focusVisible: false }, ready)).toBe(false)
  })

  it("does nothing in selection mode, during a drag, or without a provider", () => {
    expect(shouldStartIntent(mouse, { ...ready, enabled: false })).toBe(false)
    expect(shouldStartIntent(mouse, { ...ready, dragActive: true })).toBe(false)
    expect(shouldStartIntent({ kind: "focus", focusVisible: true }, { ...ready, dragActive: true })).toBe(false)
  })

  it("never reads the loading fixture cards", () => {
    for (const box of BOX_SKELETON_FIXTURES) {
      expect(shouldStartIntent(mouse, { ...ready, boxId: box.id })).toBe(false)
    }
  })
})

describe("createIntentTimer", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("fires after the dwell", () => {
    const fire = vi.fn()
    const timer = createIntentTimer()
    timer.start(fire)
    vi.advanceTimersByTime(99)
    expect(fire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fire).toHaveBeenCalledTimes(1)
  })

  it("does not fire when left after 50 ms", () => {
    const fire = vi.fn()
    const timer = createIntentTimer()
    timer.start(fire)
    vi.advanceTimersByTime(50)
    timer.cancel()
    vi.advanceTimersByTime(500)
    expect(fire).not.toHaveBeenCalled()
  })

  it("keeps one dwell when started twice", () => {
    const fire = vi.fn()
    const timer = createIntentTimer()
    timer.start(fire)
    vi.advanceTimersByTime(60)
    timer.start(fire)
    vi.advanceTimersByTime(40)
    expect(fire).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(500)
    expect(fire).toHaveBeenCalledTimes(1)
  })

  it("can start again after firing or cancelling", () => {
    const fire = vi.fn()
    const timer = createIntentTimer()
    timer.start(fire)
    vi.advanceTimersByTime(100)
    timer.start(fire)
    vi.advanceTimersByTime(100)
    expect(fire).toHaveBeenCalledTimes(2)
    timer.cancel()
    timer.start(fire)
    vi.advanceTimersByTime(100)
    expect(fire).toHaveBeenCalledTimes(3)
  })
})
