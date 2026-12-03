import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { ConfirmDialog, useConfirm, type ConfirmOptions } from "./confirm-dialog"
import { Toaster } from "./toaster"

function Harness({ onConfirm }: { onConfirm: () => void | Promise<void> }) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <p>{open ? "open" : "closed"}</p>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        onConfirm={onConfirm}
        title="Delete box?"
        description="Its items move to the parent."
        destructive
      />
    </>
  )
}

describe("ConfirmDialog", () => {
  it("shows the question as an alert dialog with the cancel button focused", async () => {
    render(<Harness onConfirm={vi.fn()} />)
    const dialog = await screen.findByRole("alertdialog", { name: "Delete box?" })
    expect(dialog).toHaveAccessibleDescription("Its items move to the parent.")
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus()
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument()
  })

  it("runs onConfirm and closes on confirm", async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    await user.click(await screen.findByRole("button", { name: "Delete" }))
    expect(onConfirm).toHaveBeenCalledOnce()
    expect(screen.getByText("closed")).toBeInTheDocument()
  })

  it("closes without confirming on cancel", async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    await user.click(await screen.findByRole("button", { name: "Cancel" }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByText("closed")).toBeInTheDocument()
  })

  it("closes without confirming on Escape", async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    await screen.findByRole("alertdialog")
    await user.keyboard("{Escape}")
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByText("closed")).toBeInTheDocument()
  })

  it("disables the buttons while onConfirm is pending", async () => {
    const user = userEvent.setup()
    let finish = () => {}
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    render(<Harness onConfirm={onConfirm} />)
    await user.click(await screen.findByRole("button", { name: "Delete" }))
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled()
    await act(async () => finish())
    expect(screen.getByText("closed")).toBeInTheDocument()
  })

  it("stays open and shows a toast when onConfirm fails", async () => {
    const user = userEvent.setup()
    render(
      <>
        <Harness onConfirm={() => Promise.reject(new Error("Delete failed"))} />
        <Toaster />
      </>
    )
    await user.click(await screen.findByRole("button", { name: "Delete" }))
    expect(await screen.findByText("Delete failed")).toBeInTheDocument()
    expect(screen.getByText("open")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled()
  })
})

function Asker({ options, onAnswer }: { options: ConfirmOptions; onAnswer: (answer: boolean) => void }) {
  const { confirm, dialog } = useConfirm()
  return (
    <>
      <button type="button" onClick={async () => onAnswer(await confirm(options))}>
        Ask
      </button>
      {dialog}
    </>
  )
}

describe("useConfirm", () => {
  const options: ConfirmOptions = { title: "Leave the page?", confirmLabel: "Leave" }

  it("resolves true when confirmed", async () => {
    const user = userEvent.setup()
    const onAnswer = vi.fn()
    render(<Asker options={options} onAnswer={onAnswer} />)
    await user.click(screen.getByRole("button", { name: "Ask" }))
    await user.click(await screen.findByRole("button", { name: "Leave" }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(true))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("resolves false when cancelled or escaped", async () => {
    const user = userEvent.setup()
    const onAnswer = vi.fn()
    render(<Asker options={options} onAnswer={onAnswer} />)

    await user.click(screen.getByRole("button", { name: "Ask" }))
    await user.click(await screen.findByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith(false))

    await user.click(screen.getByRole("button", { name: "Ask" }))
    await screen.findByRole("alertdialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2))
    expect(onAnswer).toHaveBeenLastCalledWith(false)
  })

  it("resolves false when the caller unmounts with the question open", async () => {
    const user = userEvent.setup()
    const onAnswer = vi.fn()
    const { unmount } = render(<Asker options={options} onAnswer={onAnswer} />)
    await user.click(screen.getByRole("button", { name: "Ask" }))
    await screen.findByRole("alertdialog")
    unmount()
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(false))
  })

  it("keeps a follow-up question open after the first is confirmed", async () => {
    function TwoStep({ onAnswer }: { onAnswer: (answer: boolean) => void }) {
      const { confirm, dialog } = useConfirm()
      const ask = async () => {
        if (!(await confirm({ title: "Delete the box?", destructive: true }))) return
        onAnswer(await confirm({ title: "Also delete its items?", confirmLabel: "Delete items" }))
      }
      return (
        <>
          <button type="button" onClick={ask}>
            Ask
          </button>
          {dialog}
        </>
      )
    }

    const user = userEvent.setup()
    const onAnswer = vi.fn()
    render(<TwoStep onAnswer={onAnswer} />)
    await user.click(screen.getByRole("button", { name: "Ask" }))
    await user.click(await screen.findByRole("button", { name: "Delete" }))

    expect(await screen.findByRole("alertdialog", { name: "Also delete its items?" })).toBeInTheDocument()
    // Give the first dialog's trailing close every chance to land on the second question.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog", { name: "Also delete its items?" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Delete items" }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(true))
  })
})
