import type { Box } from "@/lib/types"
import { mapBox } from "@/lib/graph/mappers"
import { readRows } from "@/lib/graph/tx"
import type { RootBoxesData } from "./types"

export function createGraphRootBoxes(): RootBoxesData {
  return {
    async listRootBoxes(userId) {
      // Anchored on the acting user: there is no RLS behind this query.
      const rows = await readRows(
        "MATCH (:User {id: $userId})-[:ROOT_BOX]->(b:Box) RETURN b ORDER BY b.position, b.id",
        { userId }
      )
      return rows.map((row) => mapBox(row.b, null) as unknown as Box)
    },
  }
}
