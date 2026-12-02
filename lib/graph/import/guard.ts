import neo4j, { type Driver } from "neo4j-driver"
import { CUTOVER_MARKER_LABEL, hasCutoverMarker } from "../cutover-marker"
import { HEARTBEAT_LABEL } from "../heartbeat"

/**
 * The guard in front of `scripts/graph/import.ts`. The import library itself
 * stays unguarded: the test world and account deletion call it for a handful
 * of users. The script is what can replace a whole live graph, so it asks:
 *
 * - a graph with the cutover marker is the record: refuse, always (no flag);
 * - a full import (no `--users`) needs an empty graph, or `--wipe-all`, which
 *   removes every node first;
 * - a scoped `--users` import keeps working on a graph without the marker.
 */
export interface ImportRequest {
  /** `--users` was given: import (and replace) only these users. */
  scoped: boolean
  /** `--wipe-all`: delete every node in the graph before a full import. */
  wipeAll: boolean
}

export interface ImportGuardChecks {
  hasCutoverMarker(): Promise<boolean>
  /** True when the graph holds no node, the keep-awake heartbeat aside. */
  graphIsEmpty(): Promise<boolean>
}

export type ImportDecision =
  | { action: "refuse"; reason: string }
  | { action: "import"; wipeAll: boolean }

export async function decideImport(request: ImportRequest, checks: ImportGuardChecks): Promise<ImportDecision> {
  if (request.scoped && request.wipeAll) {
    return { action: "refuse", reason: "--wipe-all removes every node; it cannot be combined with --users." }
  }
  if (await checks.hasCutoverMarker()) {
    return {
      action: "refuse",
      reason:
        "This graph carries the cutover marker: it is the record now and the importer would overwrite live data. " +
        "There is no override; restore from a backup instead (docs/neo4j-cutover.md).",
    }
  }
  if (request.scoped) return { action: "import", wipeAll: false }
  if (request.wipeAll) return { action: "import", wipeAll: true }
  if (await checks.graphIsEmpty()) return { action: "import", wipeAll: false }
  return {
    action: "refuse",
    reason:
      "A full import needs an empty graph. Pass --users <id>,<id> to replace only those users, " +
      "or --wipe-all to delete every node first.",
  }
}

/** The real checks against a driver. */
export function graphImportChecks(driver: Driver, database: string): ImportGuardChecks {
  return {
    hasCutoverMarker: () => hasCutoverMarker({ driver, database }),
    async graphIsEmpty() {
      const result = await driver.executeQuery(
        `MATCH (n) WHERE NOT n:${HEARTBEAT_LABEL} WITH n LIMIT 1 RETURN count(n) AS n`,
        {},
        { database, routing: neo4j.routing.READ }
      )
      return Number(result.records[0].get("n")) === 0
    },
  }
}

/**
 * Delete every node and relationship, in chunks. Only after `decideImport` said
 * `wipeAll`. A cutover marker is never deleted (one written meanwhile survives,
 * and the caller checks for it again before importing).
 */
export async function wipeEntireGraph(driver: Driver, database: string, chunk = 10_000): Promise<number> {
  let total = 0
  for (;;) {
    const result = await driver.executeQuery(
      `MATCH (n) WHERE NOT n:${CUTOVER_MARKER_LABEL} WITH n LIMIT $chunk DETACH DELETE n RETURN count(*) AS removed`,
      { chunk: neo4j.int(chunk) },
      { database }
    )
    const removed = Number(result.records[0].get("removed"))
    total += removed
    if (removed === 0) return total
  }
}
