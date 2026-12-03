import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Toaster, dismissAllToasts, toast, toastError } from "./toaster"

afterEach(async () => {
  act(() => dismissAllToasts())
  // Let the removal timers run so the next test starts with no toasts.
  await act(() => new Promise((resolve) => setTimeout(resolve, 250)))
})

describe("Toaster", () => {
  it("shows a toast's title and description", async () => {
    render(<Toaster />)
    act(() => {
      toast({ title: "Saved", description: "Your theme was saved." })
    })
    expect(await screen.findByText("Saved")).toBeInTheDocument()
    expect(screen.getByText("Your theme was saved.")).toBeInTheDocument()
  })

  it("closes on the dismiss button", async () => {
    const user = userEvent.setup()
    render(<Toaster />)
    act(() => {
      toast({ title: "Copied" })
    })
    await user.click(await screen.findByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(screen.queryByText("Copied")).not.toBeInTheDocument())
  })

  it("closes when dismissed from code", async () => {
    render(<Toaster />)
    let handle: ReturnType<typeof toast> | undefined
    act(() => {
      handle = toast({ title: "Working" })
    })
    expect(await screen.findByText("Working")).toBeInTheDocument()
    act(() => handle?.dismiss())
    await waitFor(() => expect(screen.queryByText("Working")).not.toBeInTheDocument())
  })

  it("closes by itself after its duration", async () => {
    render(<Toaster />)
    act(() => {
      toast({ title: "Brief", duration: 50 })
    })
    expect(await screen.findByText("Brief")).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText("Brief")).not.toBeInTheDocument(), { timeout: 1000 })
  })

  it("shows an error's message, or the fallback", async () => {
    render(<Toaster />)
    act(() => {
      toastError(new Error("A tag with this name already exists."))
      toastError({}, "Could not save")
    })
    expect(await screen.findByText("A tag with this name already exists.")).toBeInTheDocument()
    expect(screen.getByText("Could not save")).toBeInTheDocument()
  })

  it("runs a toast's action", async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<Toaster />)
    act(() => {
      toast({ title: "Item deleted", action: { label: "Undo", altText: "Undo the delete", onClick } })
    })
    await user.click(await screen.findByRole("button", { name: "Undo" }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it("keeps only the three newest toasts", async () => {
    render(<Toaster />)
    act(() => {
      for (const title of ["One", "Two", "Three", "Four"]) toast({ title })
    })
    expect(await screen.findByText("Four")).toBeInTheDocument()
    expect(screen.queryByText("One")).not.toBeInTheDocument()
    expect(screen.getByText("Two")).toBeInTheDocument()
  })

  it("counts only open toasts toward the cap", async () => {
    render(<Toaster />)
    let third: ReturnType<typeof toast> | undefined
    act(() => {
      toast({ title: "One" })
      toast({ title: "Two" })
      third = toast({ title: "Three" })
    })
    act(() => third?.dismiss())
    act(() => {
      toast({ title: "Four" })
    })
    expect(await screen.findByText("Four")).toBeInTheDocument()
    expect(screen.getByText("One")).toBeInTheDocument()
    expect(screen.getByText("Two")).toBeInTheDocument()
  })
})
