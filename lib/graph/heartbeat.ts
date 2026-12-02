import { writeRows } from "./tx"

/**
 * A write that keeps a free Aura instance awake.
 *
 * Aura Free pauses an instance after 72 hours without activity, and write
 * queries are what count. A paused instance stops resolving, so every read in
 * neo4j mode would fail until someone resumes it by hand; one left paused for
 * 30 days is deleted. A small collection can easily go three days without a
 * write, so the daily sweep cron (`/api/judge/sweep`) calls this once a run:
 * one write a day leaves room for two missed runs.
 *
 * The node is `(:Heartbeat {id: "heartbeat"})`. It belongs to no user, the
 * importer's "empty graph" check ignores it, and nothing reads it but this.
 */
export const HEARTBEAT_LABEL = "Heartbeat"

export interface GraphHeartbeat {
  /** ISO-8601 time of this beat. */
  at: string
  /** How many beats this graph has had. */
  beats: number
}

export async function writeGraphHeartbeat(): Promise<GraphHeartbeat> {
  const rows = await writeRows(
    `MERGE (h:${HEARTBEAT_LABEL} {id: "heartbeat"})
     SET h.at = datetime(), h.beats = coalesce(h.beats, 0) + 1
     RETURN toString(h.at) AS at, h.beats AS beats`
  )
  return { at: String(rows[0].at), beats: Number(rows[0].beats) }
}
