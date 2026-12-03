import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { Toaster, dismissAllToasts } from "@/components/ui/toaster"
import type { Tag } from "@/lib/types"
import TagSettings from "./tag-settings"

const mocks = vi.hoisted(() => ({
  supabase: { auth: { getUser: vi.fn() } },
  loadTags: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
  invalidateAll: vi.fn(),
}))

vi.mock("@/lib/supabase/client", () => ({ createSupabaseClient: () => mocks.supabase }))
vi.mock("@/lib/data/tags/client", () => ({
  loadTags: mocks.loadTags,
  createTag: mocks.createTag,
  updateTag: mocks.updateTag,
  deleteTag: mocks.deleteTag,
}))
vi.mock("@/lib/dashboard/invalidate", () => ({
  useCollectionInvalidation: () => ({ invalidateAll: mocks.invalidateAll }),
}))

function tag(id: string, name: string, color: Tag["color"] = "blue"): Tag {
  return { id, user_id: "user-1", name, color, created_at: "2026-01-01T00:00:00Z" }
}

async function renderSettings(tags: Tag[]) {
  mocks.loadTags.mockResolvedValue({ data: tags, error: null })
  render(
    <>
      <TagSettings />
      <Toaster />
    </>
  )
  await screen.findByText(`Your tags (${tags.length})`)
}

beforeEach(() => {
  vi.clearAllMocks()
  dismissAllToasts()
  mocks.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } })
  mocks.invalidateAll.mockResolvedValue(undefined)
})

describe("TagSettings", () => {
  it("lists the user's tags", async () => {
    await renderSettings([tag("t1", "Rare"), tag("t2", "Sealed", "red")])
    expect(mocks.loadTags).toHaveBeenCalledWith(mocks.supabase, "user-1")
    expect(screen.getByText("Rare")).toBeInTheDocument()
    expect(screen.getByText("Sealed")).toBeInTheDocument()
  })

  it("asks before deleting and does nothing when cancelled", async () => {
    const user = userEvent.setup()
    await renderSettings([tag("t1", "Rare")])
    await user.click(screen.getByRole("button", { name: "Delete Rare" }))

    const dialog = await screen.findByRole("alertdialog", { name: 'Delete tag "Rare"?' })
    expect(dialog).toHaveAccessibleDescription("It will be removed from all items.")
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mocks.deleteTag).not.toHaveBeenCalled()
    expect(screen.getByText("Rare")).toBeInTheDocument()
  })

  it("deletes the tag once confirmed and refreshes the collection caches", async () => {
    const user = userEvent.setup()
    mocks.deleteTag.mockResolvedValue({ data: null, error: null })
    await renderSettings([tag("t1", "Rare"), tag("t2", "Sealed")])
    await user.click(screen.getByRole("button", { name: "Delete Rare" }))
    await user.click(await screen.findByRole("button", { name: "Delete" }))

    await waitFor(() => expect(screen.queryByText("Rare")).not.toBeInTheDocument())
    expect(mocks.deleteTag).toHaveBeenCalledWith(mocks.supabase, "user-1", "t1")
    expect(mocks.invalidateAll).toHaveBeenCalledOnce()
    expect(screen.getByText("Your tags (1)")).toBeInTheDocument()
  })

  it("keeps the tag and shows a toast when the delete fails", async () => {
    const user = userEvent.setup()
    mocks.deleteTag.mockResolvedValue({ data: null, error: { message: "Network down" } })
    await renderSettings([tag("t1", "Rare")])
    await user.click(screen.getByRole("button", { name: "Delete Rare" }))
    await user.click(await screen.findByRole("button", { name: "Delete" }))

    expect(await screen.findByText("Network down")).toBeInTheDocument()
    expect(screen.getByText("Rare")).toBeInTheDocument()
    expect(mocks.invalidateAll).not.toHaveBeenCalled()
  })

  it("creates a tag", async () => {
    const user = userEvent.setup()
    mocks.createTag.mockResolvedValue({ data: tag("t2", "Graded", "green"), error: null })
    await renderSettings([tag("t1", "Rare")])
    await user.click(screen.getByRole("button", { name: /create new tag/i }))
    await user.type(screen.getByPlaceholderText("Tag name"), "  Graded ")
    await user.selectOptions(screen.getByRole("combobox"), "green")
    await user.click(screen.getByRole("button", { name: "Create" }))

    expect(await screen.findByText("Graded")).toBeInTheDocument()
    expect(mocks.createTag).toHaveBeenCalledWith(mocks.supabase, "user-1", "Graded", "green")
    expect(mocks.invalidateAll).toHaveBeenCalledOnce()
    expect(screen.getByRole("button", { name: /create new tag/i })).toBeInTheDocument()
  })

  it("shows a toast, not an alert, for a duplicate name", async () => {
    const user = userEvent.setup()
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
    mocks.createTag.mockResolvedValue({ data: null, error: { code: "23505", message: "duplicate key value" } })
    await renderSettings([tag("t1", "Rare")])
    await user.click(screen.getByRole("button", { name: /create new tag/i }))
    await user.type(screen.getByPlaceholderText("Tag name"), "Rare")
    await user.click(screen.getByRole("button", { name: "Create" }))

    expect(await screen.findByText("A tag with this name already exists.")).toBeInTheDocument()
    expect(alertSpy).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText("Tag name")).toHaveValue("Rare")
    alertSpy.mockRestore()
  })

  it("renames a tag and shows a failed rename as a toast", async () => {
    const user = userEvent.setup()
    mocks.updateTag.mockResolvedValueOnce({ data: null, error: { message: "Name too long" } })
    mocks.updateTag.mockResolvedValueOnce({ data: null, error: null })
    await renderSettings([tag("t1", "Rare")])
    await user.click(screen.getByRole("button", { name: "Rename Rare" }))
    const input = screen.getByPlaceholderText("Tag name")
    await user.clear(input)
    await user.type(input, "Mint")

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText("Name too long")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("Tag name")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText("Mint")).toBeInTheDocument()
    expect(mocks.updateTag).toHaveBeenLastCalledWith(mocks.supabase, "user-1", "t1", { name: "Mint", color: "blue" })
    expect(mocks.invalidateAll).toHaveBeenCalledOnce()
  })
})
