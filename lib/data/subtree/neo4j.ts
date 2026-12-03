import {
  ITEM_WITH_EMBEDS_PLAIN_COLUMNS,
  mapBoxPlain,
  mapItemWithEmbedsPlain,
  pgTimestampFromPair,
  plainProjection,
} from "@/lib/graph/mappers"
import { byPositionThenId } from "@/lib/graph/rows"
import { readRows } from "@/lib/graph/tx"
import type { SubtreeData } from "./types"

/** A value point bound to `v` as `[value, epochMillis, nanosecond]`: `epochPair` with the value in front. */
const VALUE_POINT = "[v.value, v.recorded_at.epochMillis, v.recorded_at.nanosecond]"

/**
 * The selected roots the user owns, plus every descendant, one row per box
 * (bound to `b`). Anchored on the acting user: a root id that is not theirs
 * matches nothing.
 */
const SUBTREE_MATCH = `
  MATCH (owner)-[:OWNS]->(root:Box) WHERE root.id IN $rootIds
  MATCH (root)<-[:CHILD_OF]-*(b:Box {user_id: $userId})
  RETURN DISTINCT b`

/** `SUBTREE_MATCH` as a list. */
const SUBTREE_BOXES = `COLLECT {${SUBTREE_MATCH}
}`

/**
 * The boxes, then the items in them with photos, tags and value history: one
 * statement, one row per box (`kind` "box", its parent in `parent_box_id`)
 * and per item (`kind` "item", `ITEM_WITH_EMBEDS_PLAIN_COLUMNS` plus
 * `[value, epochMillis, nanosecond]` points, oldest first), never one record
 * holding the whole subtree (see "Plain-value variants" in lib/graph/mappers.ts).
 */
const LOAD_SUBTREE = `
MATCH (owner:User {id: $userId})
CALL (owner) {${SUBTREE_MATCH}
}
CALL (owner, b) {
  RETURN 'box' AS kind, ${plainProjection("b", "Box")} AS item,
    null AS box_id, null AS wishlist_target_box_id, null AS photos, null AS tags,
    head([(b)-[:CHILD_OF]->(parent:Box) | parent.id]) AS parent_box_id, null AS points
  UNION ALL
  MATCH (owner)-[:OWNS]->(i:Item)-[:IN_BOX]->(b)
  RETURN 'item' AS kind, ${ITEM_WITH_EMBEDS_PLAIN_COLUMNS},
    null AS parent_box_id,
    COLLECT { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN ${VALUE_POINT} ORDER BY v.recorded_at, v.id } AS points
}
RETURN kind, item, box_id, wishlist_target_box_id, photos, tags, parent_box_id, points`

const COUNT_COLLECTION_ITEMS = `
MATCH (owner:User {id: $userId})
WITH owner, ${SUBTREE_BOXES} AS boxes
RETURN COUNT {
  UNWIND boxes AS b
  MATCH (owner)-[:OWNS]->(i:Item)-[:IN_BOX]->(b)
  WHERE NOT coalesce(i.is_wishlist, false)
  RETURN DISTINCT i
} AS itemCount`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Root ids as Postgres would take them: a value that is not a uuid fails the
 * request (PostgREST answers 22P02, the route 500) instead of matching nothing.
 */
function uuidList(rootIds: string[]): string[] {
  return Array.from(
    new Set(
      rootIds.map((id) => {
        if (typeof id !== "string" || !UUID.test(id))
          throw new Error(`invalid input syntax for type uuid: "${String(id)}"`)
        return id.toLowerCase()
      })
    )
  )
}

export function createGraphSubtree(): SubtreeData {
  return {
    async loadSubtree(userId, rootIds) {
      const rows = await readRows(LOAD_SUBTREE, { userId, rootIds: uuidList(rootIds) })
      const boxes: Record<string, unknown>[] = []
      const items: Record<string, unknown>[] = []
      rows.forEach((row) => {
        if (row.kind === "box") boxes.push(mapBoxPlain(row.item, row.parent_box_id))
        else if (row.kind === "item") {
          const item = mapItemWithEmbedsPlain(row)
          item.value_history = ((row.points as unknown[][] | null) ?? []).map((point) => ({
            value: Number(point[0]),
            recorded_at: pgTimestampFromPair([point[1], point[2]]) as string,
          }))
          items.push(item)
        }
      })
      // `ORDER BY position ASC` as Postgres sorts it (nulls last), with the id as a stable tie-break.
      return { boxes: boxes.sort(byPositionThenId), items: items.sort(byPositionThenId) }
    },

    async countCollectionItems(userId, rootIds) {
      if (rootIds.length === 0) return 0
      const [row] = await readRows(COUNT_COLLECTION_ITEMS, { userId, rootIds: uuidList(rootIds) })
      return Number(row?.itemCount ?? 0)
    },
  }
}
