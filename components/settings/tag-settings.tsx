"use client"

import { useState, useEffect } from "react"
import { Pencil, Trash2, Plus } from "lucide-react"
import { createSupabaseClient } from "@/lib/supabase/client"
import type { Tag } from "@/lib/types"
import { TAG_COLORS, type TagColor } from "@/lib/types"
import { sortTagsByColorThenName, getTagChipStyle } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useConfirm } from "@/components/ui/confirm-dialog"
import { toastError } from "@/components/ui/toaster"
import { createTag as createTagCall, deleteTag as deleteTagCall, loadTags, updateTag } from "@/lib/data/tags/client"
import { DUPLICATE_TAG_MESSAGE, MAX_TAGS_PER_USER, type TagCallResult } from "@/lib/data/tags/types"
import { useCollectionInvalidation } from "@/lib/dashboard/invalidate"

/** A failed tag call as a toast; the duplicate-name constraint (23505) gets a plain sentence. */
function toastTagError(error: NonNullable<TagCallResult<unknown>["error"]>) {
  toastError(error.code === "23505" ? DUPLICATE_TAG_MESSAGE : error.message)
}

export default function TagSettings() {
  const supabase = createSupabaseClient()
  // A tag is shown on every card that carries it: an edit or delete reaches the dashboard's cache.
  const { invalidateAll: invalidateCollectionCaches } = useCollectionInvalidation()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [tags, setTags] = useState<Tag[]>([])
  const [loading, setLoading] = useState(true)
  const [userId, setUserId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState("")
  const [editColor, setEditColor] = useState<TagColor>("blue")
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState("")
  const [newColor, setNewColor] = useState<TagColor>("blue")

  useEffect(() => {
    const load = async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser()
      if (!user) {
        setLoading(false)
        return
      }
      setUserId(user.id)
      const { data, error } = await loadTags(supabase, user.id)
      if (!error) setTags(sortTagsByColorThenName(data ?? []))
      setLoading(false)
    }
    load()
  }, [supabase])

  const startEdit = (tag: Tag) => {
    setEditingId(tag.id)
    setEditName(tag.name)
    setEditColor((tag as Tag).color ?? "blue")
  }

  const saveEdit = async () => {
    if (!editingId || !userId) return
    const name = editName.trim()
    if (!name) return
    const { error } = await updateTag(supabase, userId, editingId, { name, color: editColor })
    if (error) {
      toastTagError(error)
      return
    }
    setTags((prev) => prev.map((t) => (t.id === editingId ? { ...t, name, color: editColor } : t)))
    setEditingId(null)
    void invalidateCollectionCaches()
  }

  const cancelEdit = () => {
    setEditingId(null)
  }

  const deleteTag = async (tag: Tag) => {
    if (!userId) return
    const confirmed = await confirm({
      title: `Delete tag "${tag.name}"?`,
      description: "It will be removed from all items.",
      destructive: true,
    })
    if (!confirmed) return
    const { error } = await deleteTagCall(supabase, userId, tag.id)
    if (error) {
      toastTagError(error)
      return
    }
    setTags((prev) => prev.filter((t) => t.id !== tag.id))
    void invalidateCollectionCaches()
  }

  const createTag = async () => {
    const name = newName.trim()
    if (!name || !userId) return
    if (tags.length >= MAX_TAGS_PER_USER) {
      toastError(`Maximum ${MAX_TAGS_PER_USER} tags. Delete some to create more.`)
      return
    }
    const { data, error } = await createTagCall(supabase, userId, name, newColor)
    if (error) {
      toastTagError(error)
      return
    }
    void invalidateCollectionCaches()
    if (data) {
      setTags((prev) => sortTagsByColorThenName([...prev, data]))
      setNewName("")
      setNewColor("blue")
      setShowCreate(false)
    }
  }

  if (loading) {
    return <p className="text-fluid-sm text-muted-foreground">Loading tags…</p>
  }

  return (
    <div className="min-w-0 space-y-6">
      <div>
        <h2 className="text-fluid-xl mb-2 font-semibold">Tags</h2>
        <p className="text-fluid-sm mb-4 text-muted-foreground">
          Manage your tags: rename, change color, or delete. Deleting a tag removes it from all items. You can have up
          to {MAX_TAGS_PER_USER} tags.
        </p>
      </div>

      <div className="space-y-2">
        <Label className="text-fluid-sm">Your tags ({tags.length})</Label>
        <ul className="space-y-2">
          {tags.map((tag) => (
            <li key={tag.id} className="sk-outline flex min-w-0 flex-wrap items-center gap-2 rounded-lg p-3">
              {editingId === tag.id ? (
                <>
                  <Input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder="Tag name"
                    className="min-w-[120px] flex-1"
                  />
                  <select
                    value={editColor}
                    onChange={(e) => setEditColor(e.target.value as TagColor)}
                    className="sk-outline-control text-fluid-sm h-9 min-w-[100px] rounded-md bg-background px-3 py-1"
                  >
                    {TAG_COLORS.map((c) => (
                      <option key={c} value={c}>
                        {c.charAt(0).toUpperCase() + c.slice(1)}
                      </option>
                    ))}
                  </select>
                  <Button size="sm" onClick={saveEdit}>
                    Save
                  </Button>
                  <Button size="sm" variant="ghost" onClick={cancelEdit}>
                    Cancel
                  </Button>
                </>
              ) : (
                <>
                  <span
                    className="text-fluid-sm shrink-0 rounded-md px-2 py-0.5 font-medium"
                    style={getTagChipStyle((tag as Tag).color ?? "blue")}
                  >
                    {tag.name}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => startEdit(tag)}
                    aria-label={`Rename ${tag.name}`}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => deleteTag(tag)}
                    aria-label={`Delete ${tag.name}`}
                    className="text-destructive hover:text-destructive"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>

      {showCreate ? (
        <div className="sk-outline space-y-2 rounded-lg bg-light-muted p-4">
          <Label className="text-fluid-sm">New tag</Label>
          <div className="flex flex-wrap items-end gap-2">
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Tag name"
              className="min-w-[140px]"
            />
            <select
              value={newColor}
              onChange={(e) => setNewColor(e.target.value as TagColor)}
              className="sk-outline-control text-fluid-sm h-9 min-w-[100px] rounded-md bg-background px-3 py-1"
            >
              {TAG_COLORS.map((c) => (
                <option key={c} value={c}>
                  {c.charAt(0).toUpperCase() + c.slice(1)}
                </option>
              ))}
            </select>
            <Button size="sm" onClick={createTag} disabled={!newName.trim() || tags.length >= MAX_TAGS_PER_USER}>
              Create
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setShowCreate(false)
                setNewName("")
                setNewColor("blue")
              }}
            >
              Cancel
            </Button>
          </div>
          {tags.length >= MAX_TAGS_PER_USER && (
            <p className="text-fluid-xs text-muted-foreground">Maximum {MAX_TAGS_PER_USER} tags reached.</p>
          )}
        </div>
      ) : (
        <Button
          type="button"
          variant="outline"
          onClick={() => setShowCreate(true)}
          disabled={tags.length >= MAX_TAGS_PER_USER}
        >
          <Plus className="mr-2 h-4 w-4" />
          Create new tag
        </Button>
      )}
      {confirmDialog}
    </div>
  )
}
