import type { SupabaseClient } from "@supabase/supabase-js"
import { describe, expect, it } from "vitest"
import { createFakeSupabase, type FakeRow } from "@/lib/stats/testing/fake-supabase"
import { createSupabaseDashboard, loadSupabaseBoxTree } from "./supabase"

const OWNER = "owner"
const STRANGER = "stranger"

function boxes(count: number, userId = OWNER, prefix = "b"): FakeRow[] {
  const rows: FakeRow[] = []
  for (let i = 0; i < count; i++) {
    const id = `${prefix}${String(i).padStart(6, "0")}`
    rows.push({
      id,
      user_id: userId,
      // Ten boxes per folder, so positions repeat and only created_at and id break ties.
      parent_box_id: i < 10 ? null : `${prefix}${String(Math.floor(i / 10) - 1).padStart(6, "0")}`,
      name: id,
      position: i % 10,
      created_at: "2026-01-01T00:00:00+00:00",
      updated_at: "2026-01-01T00:00:00+00:00",
    })
  }
  return rows
}

function world(boxRows: FakeRow[], options: { failTables?: string[] } = {}) {
  return createFakeSupabase(
    {
      boxes: boxRows,
      users: [
        { id: OWNER, sharing_revision: 7 },
        { id: STRANGER, sharing_revision: 1 },
      ],
      items: [],
      tags: [],
    },
    { userId: OWNER, maxRows: 1000, ...options }
  )
}

const asClient = (client: unknown) => client as SupabaseClient

describe("loadSupabaseBoxTree", () => {
  it("pages 1,500 boxes in two requests, the first with an exact count", async () => {
    const { client, calls } = world(boxes(1500))
    const result = await loadSupabaseBoxTree(asClient(client), OWNER)
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.revision).toBe("7")
    expect(result.boxes).toHaveLength(1500)
    expect(new Set(result.boxes.map((row) => row.id)).size).toBe(1500)
    const boxCalls = calls.filter((call) => call.table === "boxes")
    expect(boxCalls).toHaveLength(2)
    expect(boxCalls[0].exactCount).toBe(true)
    expect(boxCalls[0].columns).toBe("*")
    expect(boxCalls[1].exactCount).toBe(false)
    expect(boxCalls[1].range).toEqual([1000, 1999])
    // The revision is read before the rows.
    expect(calls[0].table).toBe("users")
  })

  it("reads again when a write lands between pages, and takes the newer revision", async () => {
    const tables = { boxes: boxes(1500), users: [{ id: OWNER, sharing_revision: 7 }] }
    const { client, calls } = createFakeSupabase(tables, { userId: OWNER, maxRows: 1000 })
    const from = client.from
    let boxReads = 0
    client.from = (table: string) => {
      // Another tab writes while the second page is in flight.
      if (table === "boxes" && ++boxReads === 2) tables.users[0].sharing_revision = 8
      return from(table)
    }
    const result = await loadSupabaseBoxTree(asClient(client), OWNER)
    expect(result.status === "ok" && result.revision).toBe("8")
    expect(calls.filter((call) => call.table === "boxes")).toHaveLength(4)
  })

  it("says too large past 5,000 boxes after one request", async () => {
    const { client, calls } = world(boxes(6000))
    expect(await loadSupabaseBoxTree(asClient(client), OWNER)).toEqual({ status: "too-large" })
    expect(calls.filter((call) => call.table === "boxes")).toHaveLength(1)
  })

  it("filters out another user's boxes itself", async () => {
    const { client, calls } = world([...boxes(3), ...boxes(4, STRANGER, "s")])
    const result = await loadSupabaseBoxTree(asClient(client), OWNER)
    expect(result.status === "ok" && result.boxes.map((row) => row.id)).toEqual(["b000000", "b000001", "b000002"])
    expect(calls.find((call) => call.table === "boxes")?.filters).toContainEqual({ op: "eq", column: "user_id", value: OWNER })
  })

  it("throws when the box read fails", async () => {
    const { client } = world(boxes(3), { failTables: ["boxes"] })
    await expect(loadSupabaseBoxTree(asClient(client), OWNER)).rejects.toBeTruthy()
  })

  it("answers unchanged on the current revision, reading only users", async () => {
    const { client, calls } = world(boxes(1500))
    expect(await loadSupabaseBoxTree(asClient(client), OWNER, "7")).toEqual({ status: "unchanged" })
    expect(calls.map((call) => call.table)).toEqual(["users"])
  })

  it("reads the rows when the held revision is older", async () => {
    const { client } = world(boxes(2))
    const result = await loadSupabaseBoxTree(asClient(client), OWNER, "6")
    expect(result.status === "ok" && result.revision).toBe("7")
  })

  it("is the dashboard's loadBoxTree", async () => {
    const { client } = world(boxes(2))
    const result = await createSupabaseDashboard(asClient(client)).loadBoxTree(OWNER, null)
    expect(result.status === "ok" && result.boxes).toHaveLength(2)
  })

  it("loads the root from the tree: root boxes and counts, and the tree itself", async () => {
    const { client, calls } = world(boxes(25))
    const root = await createSupabaseDashboard(asClient(client)).loadRoot(OWNER)
    expect(root.boxes.map((row) => row.id)).toEqual(boxes(10).map((row) => row.id))
    expect(root.childBoxCounts.root).toBe(10)
    expect(root.descendantCounts.b000000).toBe(10)
    expect(root.boxTree?.boxes).toHaveLength(25)
    expect(root.boxTree?.revision).toBe("7")
    expect(calls.filter((call) => call.table === "boxes")).toHaveLength(1)
  })

  it("loads the root the old way when the tree is too large", async () => {
    const { client } = world(boxes(6000))
    const root = await createSupabaseDashboard(asClient(client)).loadRoot(OWNER)
    expect(root.boxTree).toBeNull()
    expect(root.boxes).toHaveLength(10)
  })
})
