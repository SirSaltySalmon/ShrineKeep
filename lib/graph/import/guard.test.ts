import { describe, expect, it, vi } from "vitest"
import { decideImport, type ImportGuardChecks } from "./guard"

function checks(state: { marker: boolean; empty: boolean }): ImportGuardChecks & {
  hasCutoverMarker: ReturnType<typeof vi.fn>
  graphIsEmpty: ReturnType<typeof vi.fn>
} {
  return {
    hasCutoverMarker: vi.fn(async () => state.marker),
    graphIsEmpty: vi.fn(async () => state.empty),
  }
}

describe("import guard", () => {
  it("refuses every kind of import when the graph carries the cutover marker", async () => {
    for (const request of [
      { scoped: false, wipeAll: false },
      { scoped: false, wipeAll: true },
      { scoped: true, wipeAll: false },
    ]) {
      const decision = await decideImport(request, checks({ marker: true, empty: true }))
      expect(decision.action).toBe("refuse")
      if (decision.action === "refuse") expect(decision.reason).toMatch(/cutover marker/)
    }
  })

  it("refuses a full import into a non-empty graph without --wipe-all", async () => {
    const decision = await decideImport({ scoped: false, wipeAll: false }, checks({ marker: false, empty: false }))
    expect(decision).toMatchObject({ action: "refuse" })
  })

  it("allows a full import into an empty graph, without wiping", async () => {
    const decision = await decideImport({ scoped: false, wipeAll: false }, checks({ marker: false, empty: true }))
    expect(decision).toEqual({ action: "import", wipeAll: false })
  })

  it("allows a full import with --wipe-all and asks to wipe first", async () => {
    const guard = checks({ marker: false, empty: false })
    const decision = await decideImport({ scoped: false, wipeAll: true }, guard)
    expect(decision).toEqual({ action: "import", wipeAll: true })
  })

  it("keeps scoped --users imports working on a non-empty graph without the marker", async () => {
    const guard = checks({ marker: false, empty: false })
    const decision = await decideImport({ scoped: true, wipeAll: false }, guard)
    expect(decision).toEqual({ action: "import", wipeAll: false })
    expect(guard.graphIsEmpty).not.toHaveBeenCalled()
  })

  it("refuses --wipe-all together with --users before touching the graph", async () => {
    const guard = checks({ marker: false, empty: true })
    const decision = await decideImport({ scoped: true, wipeAll: true }, guard)
    expect(decision).toMatchObject({ action: "refuse" })
    expect(guard.hasCutoverMarker).not.toHaveBeenCalled()
  })
})
