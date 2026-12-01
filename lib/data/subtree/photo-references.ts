import { readRows } from "@/lib/graph/tx"

/**
 * Of `storagePaths`, the ones a photo the user still owns references in the
 * graph. In neo4j mode the Postgres `photos` table holds none of the user's
 * rows, so `lib/api/photo-storage.ts` cannot answer this; box delete asks here
 * before removing blobs (a copied item can share a blob with a deleted one).
 */
export async function findGraphReferencedStoragePaths(userId: string, storagePaths: string[]): Promise<Set<string>> {
  if (storagePaths.length === 0) return new Set()
  const found = await readRows(
    `MATCH (:User {id: $userId})-[:OWNS]->(:Item)-[:HAS_PHOTO]->(p:Photo)
     WHERE p.storage_path IN $storagePaths
     RETURN DISTINCT p.storage_path AS path`,
    { userId, storagePaths }
  )
  return new Set(found.map((row) => row.path as string))
}
