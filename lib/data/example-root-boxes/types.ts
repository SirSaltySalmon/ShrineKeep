import type { Box } from "@/lib/types"

/**
 * WORKED EXAMPLE of a data slice. Copy this folder's layout for a real slice:
 *
 *   types.ts     the operations, in domain terms (no Supabase or Neo4j types)
 *   supabase.ts  today's query, moved here unchanged
 *   neo4j.ts     the same operation in Cypher
 *   index.ts     picks one by DATA_BACKEND
 *   *.graph.test.ts  proves both return the same thing on the same fixture
 */
export interface RootBoxesData {
  /** The user's top-level boxes, in display order. */
  listRootBoxes(userId: string): Promise<Box[]>
}
