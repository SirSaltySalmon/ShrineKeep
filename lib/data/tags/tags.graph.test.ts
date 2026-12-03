import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createGraphDashboard } from "@/lib/data/dashboard/neo4j"
import { readRows, writeRows } from "@/lib/graph/tx"
import {
  comparableSnapshot,
  createParityWorld,
  seedCollection,
  snapshotGraph,
  snapshotPostgres,
  type ParityWorld,
  type SeededCollection,
} from "@/lib/graph/testing/world"
import type { Tag, TagColor } from "@/lib/types"
import { sortTagsByColorThenName } from "@/lib/utils"
import { createGraphTag, deleteGraphTag, isDuplicateNameViolation, updateGraphTag, type GraphTagWrite } from "./neo4j"
import { deleteSupabaseTag, insertSupabaseTag, listSupabaseTags, updateSupabaseTagRow } from "./supabase"
import { MAX_TAGS_PER_USER, type TagChanges } from "./types"

type Side = "pg" | "graph"

/** What a write did, in terms both backends can produce: `ok` plus the row without volatile columns, or an error code. */
type Outcome = { ok: Record<string, unknown> } | { code: string } | { deleted: boolean }

const VOLATILE = ["id", "created_at", "updated_at"]

function stable(row: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const source = row as Record<string, unknown>
  Object.keys(source)
    .sort()
    .forEach((key) => {
      if (VOLATILE.indexOf(key) < 0) out[key] = source[key]
    })
  return out
}

function codeOf(error: unknown): string {
  return String((error as { code?: unknown }).code)
}

/** The graph result in the vocabulary of the Supabase one: the codes the route maps. */
function graphOutcome(result: GraphTagWrite): Outcome {
  if (result.status === "ok") return { ok: stable(result.tag) }
  if (result.status === "duplicate") return { code: "23505" }
  if (result.status === "not_found") return { code: "PGRST116" }
  return { code: "limit" }
}

describe("tags slice: list, create, rename, recolour, delete", () => {
  let world: ParityWorld
  let owner: string
  let stranger: string
  let seeded: SeededCollection
  let strangerSeeded: SeededCollection

  const pgClient = () => world.owner.supabase as unknown as SupabaseClient

  async function tagId(side: Side, name: string): Promise<string> {
    if (side === "pg") {
      const result = await world.pg.query("SELECT id FROM public.tags WHERE user_id = $1 AND name = $2", [owner, name])
      if (result.rows.length !== 1) throw new Error(`pg: no single tag named ${name}`)
      return result.rows[0].id as string
    }
    const rows = await readRows("MATCH (:User {id: $owner})-[:OWNS]->(t:Tag {name: $name}) RETURN t.id AS id", {
      owner,
      name,
    })
    if (rows.length !== 1) throw new Error(`graph: no single tag named ${name}`)
    return rows[0].id as string
  }

  async function revisions(userId = owner): Promise<{ pg: bigint; graph: bigint }> {
    const pg = await world.pg.query("SELECT sharing_revision::text AS r FROM public.users WHERE id = $1", [userId])
    const graph = await readRows("MATCH (u:User {id: $userId}) RETURN toString(u.sharing_revision) AS r", { userId })
    return { pg: BigInt(pg.rows[0].r), graph: BigInt(graph[0].r as string) }
  }

  async function expectSameCollection(userId = owner) {
    const fromPg = comparableSnapshot(await snapshotPostgres(world, userId))
    const fromGraph = comparableSnapshot(await snapshotGraph(userId))
    expect(fromGraph).toEqual(fromPg)
    return fromPg as { tags: Record<string, unknown>[]; itemTags: string[]; items: Record<string, unknown>[] }
  }

  /** A write both stores accept: same outcome, both bump, the graph exactly once, same collection after. */
  async function bothWrite(write: (side: Side) => Promise<Outcome>) {
    const before = await revisions()
    const pgOutcome = await write("pg")
    const graphOutcomeValue = await write("graph")
    expect(graphOutcomeValue).toEqual(pgOutcome)
    const after = await revisions()
    expect(after.pg > before.pg).toBe(true)
    expect(after.graph - before.graph).toBe(BigInt(1))
    return { outcome: pgOutcome, snapshot: await expectSameCollection(), pgBump: after.pg - before.pg }
  }

  /** A write both stores refuse or ignore: same outcome, neither revision moves, nothing changes on either side. */
  async function bothNoop(write: (side: Side) => Promise<Outcome>) {
    const before = await revisions()
    const strangerBefore = await revisions(stranger)
    const graphBefore = comparableSnapshot(await snapshotGraph(owner))
    const pgOutcome = await write("pg")
    const graphOutcomeValue = await write("graph")
    expect(graphOutcomeValue).toEqual(pgOutcome)
    expect(await revisions()).toEqual(before)
    expect(await revisions(stranger)).toEqual(strangerBefore)
    expect(comparableSnapshot(await snapshotGraph(owner))).toEqual(graphBefore)
    await expectSameCollection()
    await expectSameCollection(stranger)
    return pgOutcome
  }

  async function create(side: Side, name: string, color: TagColor): Promise<Outcome> {
    if (side === "pg") {
      const { data, error } = await insertSupabaseTag(pgClient(), owner, name, color)
      return error ? { code: codeOf(error) } : { ok: stable(data) }
    }
    try {
      return graphOutcome(await createGraphTag(owner, name, color, MAX_TAGS_PER_USER))
    } catch (error) {
      return { code: codeOf(error) }
    }
  }

  async function update(side: Side, id: string, changes: TagChanges): Promise<Outcome> {
    if (side === "pg") {
      const { data, error } = await updateSupabaseTagRow(pgClient(), owner, id, changes)
      return error ? { code: codeOf(error) } : { ok: stable(data) }
    }
    try {
      return graphOutcome(await updateGraphTag(owner, id, changes))
    } catch (error) {
      return { code: codeOf(error) }
    }
  }

  async function remove(side: Side, id: string): Promise<Outcome> {
    if (side === "pg") {
      const { data, error } = await deleteSupabaseTag(pgClient(), owner, id).select("id")
      return error ? { code: codeOf(error) } : { deleted: (data ?? []).length > 0 }
    }
    try {
      return await deleteGraphTag(owner, id)
    } catch (error) {
      return { code: codeOf(error) }
    }
  }

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    owner = world.owner.id
    stranger = world.users[1].id
    seeded = await seedCollection(world, owner, {
      tags: [
        { name: "Alpha", color: "red" },
        { name: "beta", color: "blue" },
        { name: "Gamma", color: "blue" },
        { name: "Used", color: "green" },
        { name: "Spare", color: "violet" },
        { name: "Shared", color: "yellow" },
      ],
      boxes: [
        {
          name: "Shelf",
          items: [
            { name: "Vase", tags: ["Used", "Shared"] },
            { name: "Lamp", tags: ["Used"] },
          ],
        },
      ],
      rootItems: [
        { name: "Coin", tags: ["Used", "Alpha"] },
        { name: "Plate", tags: ["Shared"] },
      ],
    })
    strangerSeeded = await seedCollection(world, stranger, {
      tags: [{ name: "Theirs", color: "orange" }],
      rootItems: [{ name: "Their item", tags: ["Theirs"] }],
    })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world?.cleanup()
  })

  it("lists the same tags in the order callers sort them", async () => {
    const { data, error } = await listSupabaseTags(pgClient(), owner)
    expect(error).toBeNull()
    const fromGraph = await createGraphDashboard().listTags(owner)
    const pgSorted = sortTagsByColorThenName((data ?? []) as Tag[])
    const graphSorted = sortTagsByColorThenName(fromGraph as unknown as Tag[])
    expect(graphSorted).toEqual(pgSorted)
    expect(graphSorted.map((tag) => tag.name)).toEqual(["Alpha", "Shared", "Used", "beta", "Gamma", "Spare"])
    expect(graphSorted.every((tag) => tag.user_id === owner)).toBe(true)
  })

  it("creates a tag with the same row and one revision bump", async () => {
    const { outcome, snapshot } = await bothWrite((side) => create(side, "Delta", "orange"))
    expect(outcome).toEqual({ ok: { color: "orange", name: "Delta", user_id: owner } })
    expect(snapshot.tags.map((tag) => tag.name)).toContain("Delta")
  })

  it("rejects a duplicate name the way Postgres does (23505)", async () => {
    expect(await bothNoop((side) => create(side, "Alpha", "red"))).toEqual({ code: "23505" })
    // Names are case-sensitive on both stores.
    await bothWrite((side) => create(side, "alpha", "red"))
  })

  it("recognises Neo4j's own tag_owner_name violation as a duplicate name", async () => {
    let caught: unknown
    try {
      await writeRows(
        "MATCH (owner:User {id: $userId}) CREATE (owner)-[:OWNS]->(:Tag {id: randomUUID(), user_id: $userId, name: 'Alpha', color: 'red'})",
        { userId: owner }
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeDefined()
    expect(isDuplicateNameViolation(caught)).toBe(true)
    expect(isDuplicateNameViolation(new Error("Neo4j: connection refused"))).toBe(false)
    await expectSameCollection()
  })

  it("rejects a colour outside TAG_COLORS (23514)", async () => {
    expect(await bothNoop((side) => create(side, "Pinkish", "pink" as TagColor))).toEqual({ code: "23514" })
    const id = seeded.tagIds.Spare
    expect(await bothNoop((side) => update(side, id, { color: "pink" as TagColor }))).toEqual({ code: "23514" })
  })

  it("renames a tag attached to several items, bumping once", async () => {
    const { outcome, snapshot } = await bothWrite(async (side) =>
      update(side, await tagId(side, "Used"), { name: "Used now" })
    )
    expect(outcome).toEqual({ ok: { color: "green", name: "Used now", user_id: owner } })
    expect(snapshot.itemTags.filter((pair) => pair.endsWith("# Used now"))).toHaveLength(3)
  })

  it("recolours an attached tag and an unused one", async () => {
    await bothWrite((side) => update(side, seeded.tagIds.Shared, { color: "indigo" }))
    const { outcome } = await bothWrite((side) => update(side, seeded.tagIds.Spare, { color: "red", name: "Spare" }))
    expect(outcome).toEqual({ ok: { color: "red", name: "Spare", user_id: owner } })
  })

  it("rejects renaming onto another tag's name and allows keeping its own", async () => {
    expect(await bothNoop((side) => update(side, seeded.tagIds.Gamma, { name: "beta" }))).toEqual({ code: "23505" })
    await bothWrite((side) => update(side, seeded.tagIds.Gamma, { name: "Gamma" }))
  })

  it("treats another user's tag, an unknown id and a malformed id the same on both stores", async () => {
    const theirs = strangerSeeded.tagIds.Theirs
    expect(await bothNoop((side) => update(side, theirs, { name: "Stolen" }))).toEqual({ code: "PGRST116" })
    expect(await bothNoop((side) => update(side, randomUUID(), { name: "Ghost" }))).toEqual({ code: "PGRST116" })
    expect(await bothNoop((side) => update(side, "not-a-uuid", { name: "Bad" }))).toEqual({ code: "22P02" })

    expect(await bothNoop((side) => remove(side, theirs))).toEqual({ deleted: false })
    expect(await bothNoop((side) => remove(side, randomUUID()))).toEqual({ deleted: false })
    expect(await bothNoop((side) => remove(side, "1 OR 1=1"))).toEqual({ code: "22P02" })

    // The stranger's tag and its link are untouched on both stores.
    const strangerSnapshot = await expectSameCollection(stranger)
    expect(strangerSnapshot.itemTags).toEqual(["Their item # Theirs"])
  })

  it("accepts an upper-case id as Postgres does", async () => {
    await bothWrite((side) => update(side, seeded.tagIds.beta.toUpperCase(), { color: "violet" }))
  })

  it("deletes an unused tag", async () => {
    const { outcome, snapshot } = await bothWrite(async (side) => remove(side, await tagId(side, "Delta")))
    expect(outcome).toEqual({ deleted: true })
    expect(snapshot.tags.map((tag) => tag.name)).not.toContain("Delta")
  })

  it("deletes a tag attached to several items together with its links", async () => {
    const { outcome, snapshot, pgBump } = await bothWrite((side) => remove(side, seeded.tagIds.Used))
    expect(outcome).toEqual({ deleted: true })
    expect(snapshot.itemTags).toEqual(["Coin # Alpha", "Plate # Shared", "Vase # Shared"])
    expect(snapshot.items.map((item) => item.name).sort()).toEqual(["Coin", "Lamp", "Plate", "Vase"])
    // Postgres bumps from the tags trigger and again from the cascaded item_tags delete; the graph once.
    expect(pgBump >= BigInt(1)).toBe(true)
    const links = await readRows(
      "MATCH (:User {id: $owner})-[:OWNS]->(:Item)-[r:TAGGED]->(:Tag) RETURN count(r) AS n",
      {
        owner,
      }
    )
    expect(Number(links[0].n)).toBe(3)
  })

  it("stops at the tag cap without writing or bumping", async () => {
    const before = await revisions()
    const count = (await createGraphDashboard().listTags(owner)).length
    expect(await createGraphTag(owner, "Over the cap", "blue", count)).toEqual({ status: "limit" })
    expect(await createGraphTag(owner, "Under the cap", "blue", count + 1)).toMatchObject({ status: "ok" })
    const after = await revisions()
    expect(after.graph - before.graph).toBe(BigInt(1))
    const names = (await createGraphDashboard().listTags(owner)).map((tag) => tag.name)
    expect(names).not.toContain("Over the cap")
    // Put Postgres back in step for afterAll-free comparisons later.
    await insertSupabaseTag(pgClient(), owner, "Under the cap", "blue")
    await expectSameCollection()
  })
})
