import { readRows, writeRows } from "./tx"

/**
 * The cutover marker: one `(:CutoverMarker {id: "cutover", at: datetime()})`
 * node, written once the graph has been imported from Postgres and verified.
 *
 * It says "this graph is the real one". Code that would act on the graph's
 * view of the world in a way that cannot be undone (deleting stored files
 * because the graph no longer references them) requires it, so an empty or
 * half-imported graph never makes every image look unreferenced. The importer
 * refuses to run against a graph that carries it.
 */
export const CUTOVER_MARKER_LABEL = "CutoverMarker"

export interface CutoverMarker {
  id: string
  /** ISO-8601 time the marker was written. */
  at: string
}

/** The marker, or null when the graph does not carry one. */
export async function readCutoverMarker(): Promise<CutoverMarker | null> {
  const rows = await readRows(
    `MATCH (m:${CUTOVER_MARKER_LABEL} {id: "cutover"}) RETURN m.id AS id, toString(m.at) AS at LIMIT 1`
  )
  if (rows.length === 0) return null
  return { id: String(rows[0].id), at: String(rows[0].at) }
}

/** Write the marker; idempotent (an existing marker keeps its time). */
export async function writeCutoverMarker(): Promise<CutoverMarker> {
  const rows = await writeRows(
    `MERGE (m:${CUTOVER_MARKER_LABEL} {id: "cutover"})
     ON CREATE SET m.at = datetime()
     RETURN m.id AS id, toString(m.at) AS at`
  )
  return { id: String(rows[0].id), at: String(rows[0].at) }
}

export async function hasCutoverMarker(): Promise<boolean> {
  return (await readCutoverMarker()) !== null
}
