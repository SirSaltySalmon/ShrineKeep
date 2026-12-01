import { beforeEach, describe, expect, it, vi } from "vitest"
import { END_SESSION_PATH, redirectIfAccountGone } from "./account-gone"

const { mockRedirect } = vi.hoisted(() => ({ mockRedirect: vi.fn() }))

vi.mock("next/navigation", () => ({ redirect: mockRedirect }))

describe("redirectIfAccountGone", () => {
  beforeEach(() => vi.clearAllMocks())

  it("sends a session with no profile row to have its cookies removed", () => {
    redirectIfAccountGone(null, { code: "PGRST116" })
    expect(mockRedirect).toHaveBeenCalledWith(END_SESSION_PATH)
  })

  it("does nothing when the row is there", () => {
    redirectIfAccountGone({ name: "Ada" }, null)
    expect(mockRedirect).not.toHaveBeenCalled()
  })

  it("does not treat a failed read as a deleted account", () => {
    redirectIfAccountGone(null, { code: "08006" })
    redirectIfAccountGone(null, null)
    redirectIfAccountGone(null, undefined)
    expect(mockRedirect).not.toHaveBeenCalled()
  })
})
