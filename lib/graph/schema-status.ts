import { GRAPH_SCHEMA_STATEMENTS } from "./schema"
import { readRows, type GraphRow, type ReadOptions } from "./tx"

/**
 * Whether the live graph has every constraint and index `lib/graph/schema.ts`
 * declares. Read-only: it reports, it never creates anything (that is
 * `npm run graph:schema`). Used by `/api/health`.
 */

export interface GraphSchemaStatus {
  /** Declared constraints and indexes that the database does not have. */
  missing: string[]
  /** Declared indexes that exist but are not usable yet (still populating, or failed). */
  notOnline: string[]
}

const DECLARATION =
  /^CREATE\s+(?:(?:FULLTEXT|RANGE|TEXT|POINT|VECTOR|LOOKUP)\s+)?(CONSTRAINT|INDEX)\s+(\w+)\s+IF\s+NOT\s+EXISTS\b/i

export interface DeclaredSchemaObject {
  kind: "constraint" | "index"
  name: string
}

/** The names `schema.ts` declares, read from its statements. */
export function declaredSchemaObjects(statements: readonly string[] = GRAPH_SCHEMA_STATEMENTS): DeclaredSchemaObject[] {
  const declared: DeclaredSchemaObject[] = []
  for (const statement of statements) {
    const match = DECLARATION.exec(statement.trim())
    if (!match) continue
    declared.push({ kind: match[1].toUpperCase() === "CONSTRAINT" ? "constraint" : "index", name: match[2] })
  }
  return declared
}

/** Compare the declaration with what `SHOW CONSTRAINTS` / `SHOW INDEXES` returned. */
export function compareGraphSchema(
  declared: readonly DeclaredSchemaObject[],
  constraints: readonly GraphRow[],
  indexes: readonly GraphRow[]
): GraphSchemaStatus {
  const constraintNames = new Set<string>()
  for (const row of constraints) if (typeof row.name === "string") constraintNames.add(row.name)
  const indexStates: Record<string, string> = {}
  for (const row of indexes) {
    if (typeof row.name === "string") indexStates[row.name] = typeof row.state === "string" ? row.state : ""
  }

  const missing: string[] = []
  const notOnline: string[] = []
  for (const object of declared) {
    if (object.kind === "constraint") {
      if (!constraintNames.has(object.name)) missing.push(object.name)
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(indexStates, object.name)) missing.push(object.name)
    else if (indexStates[object.name] !== "ONLINE") notOnline.push(object.name)
  }
  return { missing, notOnline }
}

/** Read the live schema and compare it with `schema.ts`. Throws if the graph is unreachable. */
export async function readGraphSchemaStatus(options: ReadOptions = {}): Promise<GraphSchemaStatus> {
  const [constraints, indexes] = await Promise.all([
    readRows("SHOW CONSTRAINTS YIELD name RETURN name", {}, options),
    readRows("SHOW INDEXES YIELD name, state RETURN name, state", {}, options),
  ])
  return compareGraphSchema(declaredSchemaObjects(), constraints, indexes)
}
