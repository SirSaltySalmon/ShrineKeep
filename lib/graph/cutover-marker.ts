import neo4j, { type Driver } from "neo4j-driver"
import { getGraphDatabase, getGraphDriver } from "./driver"
import { pgTimestamp } from "./mappers"

/**
 * The cutover marker: one node, `(:CutoverMarker {id: "cutover", at: datetime()})`,
 * written once the graph has been imported from Postgres and verified
 * (docs/neo4j-cutover.md). From then on the graph is the record:
 *
 * - the importer refuses to run against a graph that carries it;
 * - storage may be deleted on the graph's word only when `graphMayDeleteStorage()`
 *   AND the marker exists, so an empty or wrong graph cannot make every image
 *   look unreferenced.
 *
 * Every function takes an optional `{ driver, database }` so scripts can aim at
 * a target of their choice; the default is the app's driver.
 */
export const CUTOVER_MARKER_LABEL = "CutoverMarker"
const MARKER_ID = "cutover"

export interface CutoverMarker {
  /** When the marker was written, as PostgREST prints a `timestamptz`. */
  at: string
}

export interface GraphTarget {
  driver?: Driver
  database?: string
}

function target(options: GraphTarget): { driver: Driver; database: string } {
  return { driver: options.driver ?? getGraphDriver(), database: options.database ?? getGraphDatabase() }
}

export async function readCutoverMarker(options: GraphTarget = {}): Promise<CutoverMarker | null> {
  const { driver, database } = target(options)
  const result = await driver.executeQuery(
    `MATCH (m:${CUTOVER_MARKER_LABEL} {id: $id}) RETURN m.at AS at LIMIT 1`,
    { id: MARKER_ID },
    { database, routing: neo4j.routing.READ }
  )
  if (result.records.length === 0) return null
  return { at: pgTimestamp(result.records[0].get("at")) ?? "" }
}

export async function hasCutoverMarker(options: GraphTarget = {}): Promise<boolean> {
  return (await readCutoverMarker(options)) !== null
}

/** Write the marker if it is absent. Idempotent: an existing marker keeps its original time. */
export async function writeCutoverMarker(options: GraphTarget = {}): Promise<CutoverMarker & { created: boolean }> {
  const { driver, database } = target(options)
  const result = await driver.executeQuery(
    `MERGE (m:${CUTOVER_MARKER_LABEL} {id: $id})
     ON CREATE SET m.at = datetime(), m.created_now = true
     WITH m, coalesce(m.created_now, false) AS created
     REMOVE m.created_now
     RETURN m.at AS at, created`,
    { id: MARKER_ID },
    { database }
  )
  const record = result.records[0]
  return { at: pgTimestamp(record.get("at")) ?? "", created: record.get("created") === true }
}
