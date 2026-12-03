import type { SupabaseClient } from "@supabase/supabase-js"
import { describe, expect, it, vi } from "vitest"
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
    expect(calls.find((call) => call.table === "boxes")?.filters).toContainEqual({
      op: "eq",
      column: "user_id",
      value: OWNER,
    })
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

describe("loadSupabaseBoxTree through the dashboard_box_tree SQL function", () => {
  /** The paging world above, plus an `rpc` that answers as told. */
  function withRpc(answer: { data: unknown; error: unknown }, boxRows: FakeRow[] = boxes(12)) {
    const fake = world(boxRows)
    const rpc = vi.fn(async () => answer)
    return { client: asClient({ ...fake.client, rpc }), rpc, calls: fake.calls }
  }

  const rows = boxes(3)

  it("asks once, with the cap and the held revision, and reads no table", async () => {
    const { client, rpc, calls } = withRpc({ data: { revision: "9", boxes: rows }, error: null })
    const result = await loadSupabaseBoxTree(client, OWNER, "8")
    expect(result).toEqual({ status: "ok", revision: "9", boxes: rows })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith("dashboard_box_tree", { p_max_boxes: 5000, p_have_revision: "8" })
    expect(calls).toHaveLength(0)
  })

  it("passes on unchanged and too large", async () => {
    expect(await loadSupabaseBoxTree(withRpc({ data: { unchanged: true }, error: null }).client, OWNER, "9")).toEqual({
      status: "unchanged",
    })
    expect(await loadSupabaseBoxTree(withRpc({ data: { too_large: true }, error: null }).client, OWNER)).toEqual({
      status: "too-large",
    })
  })

  it("keeps the cap within a Postgres integer", async () => {
    const { client, rpc } = withRpc({ data: { revision: "9", boxes: [] }, error: null })
    await loadSupabaseBoxTree(client, OWNER, null, Number.MAX_SAFE_INTEGER)
    expect(rpc).toHaveBeenCalledWith("dashboard_box_tree", { p_max_boxes: 2_000_000_000, p_have_revision: null })
  })

  it("is an empty tree for an owner with no boxes, and has no revision when the function knows none", async () => {
    const { client } = withRpc({ data: { revision: null, boxes: [] }, error: null })
    expect(await loadSupabaseBoxTree(client, OWNER)).toEqual({ status: "ok", revision: null, boxes: [] })
  })

  it("reads in two steps when the function does not exist yet", async () => {
    for (const code of ["PGRST202", "42883"]) {
      const { client, calls } = withRpc({ data: null, error: { code, message: "not found" } })
      const result = await loadSupabaseBoxTree(client, OWNER)
      expect(result.status).toBe("ok")
      if (result.status === "ok") {
        expect(result.revision).toBe("7")
        expect(result.boxes).toHaveLength(12)
      }
      expect(calls.map((call) => call.table)).toEqual(["users", "boxes"])
    }
  })

  it("reads in two steps for a caller the function refuses as having no user", async () => {
    const { client, calls } = withRpc({ data: null, error: { code: "28000", message: "requires a signed-in user" } })
    expect((await loadSupabaseBoxTree(client, OWNER)).status).toBe("ok")
    expect(calls.map((call) => call.table)).toEqual(["users", "boxes"])
  })

  it("throws on any other failure of the function, without reading in its place", async () => {
    const { client, calls } = withRpc({ data: null, error: { code: "57014", message: "statement timeout" } })
    await expect(loadSupabaseBoxTree(client, OWNER)).rejects.toMatchObject({ code: "57014" })
    expect(calls).toHaveLength(0)
  })

  it("can be told to skip the function", async () => {
    const { client, rpc, calls } = withRpc({ data: { revision: "9", boxes: rows }, error: null })
    const result = await loadSupabaseBoxTree(client, OWNER, null, undefined, { rpc: false })
    expect(rpc).not.toHaveBeenCalled()
    expect(result.status === "ok" && result.revision).toBe("7")
    expect(calls.map((call) => call.table)).toEqual(["users", "boxes"])
  })
})
