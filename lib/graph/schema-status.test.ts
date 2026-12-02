import { describe, expect, it } from "vitest"
import { GRAPH_SCHEMA_STATEMENTS } from "./schema"
import { compareGraphSchema, declaredSchemaObjects } from "./schema-status"

describe("graph schema status", () => {
  it("reads a name from every statement in schema.ts", () => {
    const declared = declaredSchemaObjects()
    expect(declared).toHaveLength(GRAPH_SCHEMA_STATEMENTS.length)
    expect(declared).toContainEqual({ kind: "constraint", name: "user_id" })
    expect(declared).toContainEqual({ kind: "index", name: "item_text" })
    expect(declared).toContainEqual({ kind: "index", name: "photo_asset" })
  })

  it("reports missing and not-yet-online objects", () => {
    const declared = declaredSchemaObjects([
      "CREATE CONSTRAINT user_id IF NOT EXISTS FOR (n:User) REQUIRE n.id IS UNIQUE",
      "CREATE CONSTRAINT box_id IF NOT EXISTS FOR (n:Box) REQUIRE n.id IS UNIQUE",
      "CREATE INDEX box_owner IF NOT EXISTS FOR (n:Box) ON (n.user_id)",
      "CREATE FULLTEXT INDEX item_text IF NOT EXISTS FOR (n:Item) ON EACH [n.name]",
      "CREATE INDEX photo_storage_path IF NOT EXISTS FOR (n:Photo) ON (n.storage_path)",
    ])
    const status = compareGraphSchema(
      declared,
      [{ name: "user_id" }, { name: "extra_constraint" }],
      [
        { name: "user_id", state: "ONLINE" },
        { name: "box_owner", state: "ONLINE" },
        { name: "item_text", state: "POPULATING" },
      ]
    )
    expect(status).toEqual({ missing: ["box_id", "photo_storage_path"], notOnline: ["item_text"] })
  })

  it("is clean when everything exists", () => {
    const declared = declaredSchemaObjects()
    const constraints = declared.filter((o) => o.kind === "constraint").map((o) => ({ name: o.name }))
    const indexes = declared.map((o) => ({ name: o.name, state: "ONLINE" }))
    expect(compareGraphSchema(declared, constraints, indexes)).toEqual({ missing: [], notOnline: [] })
  })
})
