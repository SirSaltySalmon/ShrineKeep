import { mapBox, mapItemWithEmbeds, pgTimestamp } from "@/lib/graph/mappers"
import { readRows } from "@/lib/graph/tx"
import type { SubtreeData } from "./types"

/**
 * The selected roots the user owns, plus every descendant. Anchored on the
 * acting user: a root id that is not theirs matches nothing.
 */
const SUBTREE_BOXES = `
COLLECT {
  MATCH (owner)-[:OWNS]->(root:Box) WHERE root.id IN $rootIds
  MATCH (root)<-[:CHILD_OF]-*(b:Box {user_id: $userId})
  RETURN DISTINCT b
}`

/** Boxes, then items with photos, tags and value history: one round trip. */
const LOAD_SUBTREE = `
MATCH (owner:User {id: $userId})
WITH owner, ${SUBTREE_BOXES} AS boxes
RETURN
  [b IN boxes | {b: b, parent_box_id: head([(b)-[:CHILD_OF]->(parent:Box) | parent.id])}] AS boxes,
  COLLECT {
    UNWIND boxes AS b
    MATCH (owner)-[:OWNS]->(i:Item)-[:IN_BOX]->(b)
    RETURN {
      i: i,
      box_id: b.id,
      wishlist_target_box_id: head([(i)-[:WISHLIST_FOR]->(w:Box) | w.id]),
      photos: COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id },
      tags: COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) RETURN t ORDER BY t.name, t.id },
      values: COLLECT { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN v ORDER BY v.recorded_at, v.id }
    } AS item
  } AS items`

const COUNT_COLLECTION_ITEMS = `
MATCH (owner:User {id: $userId})
WITH owner, ${SUBTREE_BOXES} AS boxes
RETURN COUNT {
  UNWIND boxes AS b
  MATCH (owner)-[:OWNS]->(i:Item)-[:IN_BOX]->(b)
  WHERE NOT coalesce(i.is_wishlist, false)
  RETURN DISTINCT i
} AS itemCount`

/** `ORDER BY position ASC` as Postgres sorts it (nulls last), with the id as a stable tie-break. */
function byPosition(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const left = (a.position as number | null | undefined) ?? null
  const right = (b.position as number | null | undefined) ?? null
  if (left !== right) {
    if (left === null) return 1
    if (right === null) return -1
    return left - right
  }
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Root ids as Postgres would take them: a value that is not a uuid fails the
 * request (PostgREST answers 22P02, the route 500) instead of matching nothing.
 */
function uuidList(rootIds: string[]): string[] {
  return Array.from(
    new Set(
      rootIds.map((id) => {
        if (typeof id !== "string" || !UUID.test(id)) throw new Error(`invalid input syntax for type uuid: "${String(id)}"`)
        return id.toLowerCase()
      })
    )
  )
}

type ValueNode = { properties?: Record<string, unknown> }

export function createGraphSubtree(): SubtreeData {
  return {
    async loadSubtree(userId, rootIds) {
      const [row] = await readRows(LOAD_SUBTREE, { userId, rootIds: uuidList(rootIds) })
      if (!row) return { boxes: [], items: [] }
      const boxes = ((row.boxes as { b: unknown; parent_box_id: unknown }[]) ?? [])
        .map((entry) => mapBox(entry.b, entry.parent_box_id))
        .sort(byPosition)
      const items = ((row.items as Record<string, unknown>[]) ?? [])
        .map((entry) => {
          const item = mapItemWithEmbeds(entry)
          item.value_history = ((entry.values as ValueNode[]) ?? []).map((point) => ({
            value: Number(point.properties?.value),
            recorded_at: pgTimestamp(point.properties?.recorded_at) as string,
          }))
          return item
        })
        .sort(byPosition)
      return { boxes, items }
    },

    async countCollectionItems(userId, rootIds) {
      if (rootIds.length === 0) return 0
      const [row] = await readRows(COUNT_COLLECTION_ITEMS, { userId, rootIds: uuidList(rootIds) })
      return Number(row?.itemCount ?? 0)
    },
  }
}
