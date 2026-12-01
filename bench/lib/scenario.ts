import type { SupabaseClient } from "@supabase/supabase-js"
import type { Pool } from "pg"
import type { GraphParams, GraphRow } from "../../lib/graph/tx"
import type { ScaleName } from "../seed/generate"

/** What every scenario gets. All of it points at the local stack. */
export interface BenchContext {
  scale: ScaleName
  /** The user who owns the big synthetic collection for this scale. */
  focusUserId: string
  /** Accepted friends of the focus user; each owns a small collection. */
  friendUserIds: string[]
  /** [0-2] have pending requests to the focus user, [3] is blocked by them, [4] blocks them, [5] is unrelated. */
  strangerUserIds: string[]
  /** supabase-js as the focus user through PostgREST: the path the app takes today. */
  supabase: SupabaseClient
  /** supabase-js as service_role through PostgREST: how the app calls the sharing/social RPCs. */
  service: SupabaseClient
  /** Direct SQL, for the best-case Postgres contender and for setup/reset. */
  pg: Pool
  sql<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>
  /** One Cypher statement in a read transaction. */
  cypher(text: string, params?: GraphParams): Promise<GraphRow[]>
  /** One Cypher statement in a write transaction. */
  cypherWrite(text: string, params?: GraphParams): Promise<GraphRow[]>
}

/**
 * The three ways to answer the same question:
 * - `app`: what the app does today (existing TypeScript through supabase-js and PostgREST);
 * - `sql`: the best single-statement Postgres answer (typically a recursive CTE), sent directly;
 * - `cypher`: the Neo4j answer.
 * A scenario may leave one out when it does not exist (say so in `notes`).
 */
export type ContenderName = "app" | "sql" | "cypher"

export interface Scenario<P = unknown, R = unknown> {
  /** File-name style id, e.g. `tree-ancestors`. */
  name: string
  /** One line a reader of the report understands. */
  title: string
  notes?: string
  /** Choose the inputs (which box, which items) once per scale. Not timed. */
  setup(ctx: BenchContext): Promise<P>
  contenders: Partial<Record<ContenderName, (ctx: BenchContext, params: P) => Promise<R>>>
  /**
   * Reduce a result to what must match across contenders (ids, counts, sums),
   * in a canonical order. All contenders are compared on this before timing;
   * a scenario whose contenders disagree is reported as a failure, not timed.
   */
  normalize(result: R): unknown
  /** For scenarios that write: undo the write after every call. Not timed. */
  reset?(ctx: BenchContext, params: P): Promise<void>
  /** Runs once after the scenario, even when it fails: remove anything `setup` created (scratch users, temp rows). Not timed. */
  teardown?(ctx: BenchContext, params: P): Promise<void>
  /** Timed calls per contender. Default 30 (10 for the largest scale). */
  iterations?: number
}

export function defineScenario<P, R>(scenario: Scenario<P, R>): Scenario<P, R> {
  return scenario
}
