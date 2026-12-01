import { GraphUserMissingError, LOCK_OWNER, readRows, writeRows, type GraphRow } from "@/lib/graph/tx"
import { mapItem, pgTimestamp, plainProperties } from "@/lib/graph/mappers"
import { castUuidList } from "./pg-errors"
import {
  SOURCE_BOXES_MISSING,
  SOURCE_ITEMS_MISSING,
  type CopySource,
  type LoadedItems,
  type LoadedTrees,
  type SourceBoxRow,
  type SourceItemRow,
  type SourcePhotoRow,
  type SourceTreeItemRow,
  type SourceValueRow,
} from "./types"

/**
 * The reads behind copy and paste for neo4j mode. Each is one statement
 * anchored on the acting user, where the Supabase path walks the tree one
 * PostgREST round trip per level and then reads items and history separately.
 * Rows come back in the shapes PostgREST gives, so `lib/api/copy-expand.ts`
 * builds identical payloads from either backend.
 */

/**
 * The subtree under `root`, root included. Every box the walk passes through
 * must be the user's, as the per-level `.eq("user_id", ...)` reads require.
 */
const SUBTREE = "(root) (()<-[:CHILD_OF]-(:Box {user_id: $userId}))* (b:Box)"

/** An item bound to `i` with the embeds `copy-expand` reads, as one map. */
const ITEM_ENTRY = `{
  i: i,
  box_id: head(COLLECT { MATCH (i)-[:IN_BOX]->(x:Box) RETURN x.id }),
  wishlist_target_box_id: head(COLLECT { MATCH (i)-[:WISHLIST_FOR]->(x:Box) RETURN x.id }),
  photos: COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id },
  tag_ids: COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) WHERE t.user_id = $userId RETURN t.id },
  history: COLLECT { MATCH (i)-[:HAS_VALUE]->(v:ValuePoint) RETURN v ORDER BY v.recorded_at, v.id }
}`

interface ItemEntry {
  item: SourceTreeItemRow
  history: SourceValueRow[]
}

function mapEntry(entry: GraphRow): ItemEntry {
  const row = mapItem(entry.i, entry.box_id, entry.wishlist_target_box_id)
  const id = row.id as string
  const photos = ((entry.photos as unknown[] | null) ?? []).map((photo): SourcePhotoRow => {
    const props = plainProperties(photo)
    return {
      url: props.url as string,
      storage_path: (props.storage_path as string | undefined) ?? null,
      asset_id: (props.asset_id as string | undefined) ?? null,
      is_thumbnail: props.is_thumbnail as boolean,
    }
  })
  const history = ((entry.history as unknown[] | null) ?? []).map((point): SourceValueRow => {
    const props = plainProperties(point)
    return { item_id: id, value: props.value as number, recorded_at: pgTimestamp(props.recorded_at) as string }
  })
  return {
    item: {
      id,
      user_id: row.user_id as string,
      name: row.name as string,
      description: row.description as string | null,
      current_value: row.current_value as number | null,
      acquisition_date: row.acquisition_date as string | null,
      acquisition_price: row.acquisition_price as number | null,
      expected_price: row.expected_price as number | null,
      thumbnail_url: row.thumbnail_url as string | null,
      is_wishlist: row.is_wishlist === true,
      wishlist_target_box_id: row.wishlist_target_box_id as string | null,
      box_id: row.box_id as string | null,
      position: row.position as number,
      photos,
      item_tags: ((entry.tag_ids as string[] | null) ?? []).map((tagId) => ({ tag: { id: tagId } })),
    },
    history,
  }
}

async function loadItems(userId: string, dedupedIds: string[]): Promise<LoadedItems> {
  const ids = castUuidList(dedupedIds)
  const rows = await readRows(
    `MATCH (owner:User {id: $userId})
     MATCH (i:Item) WHERE i.id IN $ids AND i.user_id = $userId AND (owner)-[:OWNS]->(i)
     RETURN ${ITEM_ENTRY} AS entry`,
    { userId, ids }
  )
  if (rows.length !== dedupedIds.length) throw new Error(SOURCE_ITEMS_MISSING)
  const entries = rows.map((row) => mapEntry(row.entry as GraphRow))
  const items: SourceItemRow[] = entries.map((entry) => {
    const { box_id: _boxId, position: _position, ...item } = entry.item
    return item
  })
  return { rows: items, history: sortHistory(entries) }
}

/** All value points, oldest first, as the one `.order("recorded_at")` read returns them. */
function sortHistory(entries: ItemEntry[]): SourceValueRow[] {
  const all: SourceValueRow[] = []
  entries.forEach((entry) => entry.history.forEach((point) => all.push(point)))
  // Stable: points with the same instant keep their per-item order.
  return all
    .map((point, index) => ({ point, index, at: Date.parse(point.recorded_at) }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map((entry) => entry.point)
}

async function loadTrees(userId: string, rootIds: string[]): Promise<LoadedTrees> {
  const ids = castUuidList(rootIds)
  const rows = await readRows(
    `MATCH (owner:User {id: $userId})
     MATCH (root:Box) WHERE root.id IN $ids AND root.user_id = $userId AND (owner)-[:OWNS]->(root)
     MATCH ${SUBTREE}
     WITH DISTINCT b
     RETURN b { .id, .name, .description, .position } AS box,
       head(COLLECT { MATCH (b)-[:CHILD_OF]->(parent:Box) RETURN parent.id }) AS parent_box_id,
       COLLECT {
         MATCH (i:Item)-[:IN_BOX]->(b) WHERE i.user_id = $userId AND i.is_wishlist = false
         RETURN ${ITEM_ENTRY} ORDER BY i.position, i.created_at, i.id
       } AS items,
       COLLECT {
         MATCH (i:Item)-[:WISHLIST_FOR]->(b) WHERE i.user_id = $userId AND i.is_wishlist = true
         RETURN ${ITEM_ENTRY} ORDER BY i.position, i.created_at, i.id
       } AS wishlist
     ORDER BY b.position, b.created_at, b.id`,
    { userId, ids }
  )
  const boxes: SourceBoxRow[] = rows.map((row) => {
    const box = row.box as Record<string, unknown>
    return {
      id: box.id as string,
      parent_box_id: (row.parent_box_id as string | null) ?? null,
      name: box.name as string,
      description: (box.description as string | null | undefined) ?? null,
      position: (box.position as number | null | undefined) ?? (null as unknown as number),
    }
  })
  const found = new Set(boxes.map((box) => box.id))
  if (rootIds.some((id) => !found.has(id))) throw new Error(SOURCE_BOXES_MISSING)

  const itemEntries: ItemEntry[] = []
  const wishlistEntries: ItemEntry[] = []
  rows.forEach((row) => {
    ;((row.items as GraphRow[] | null) ?? []).forEach((entry) => itemEntries.push(mapEntry(entry)))
    ;((row.wishlist as GraphRow[] | null) ?? []).forEach((entry) => wishlistEntries.push(mapEntry(entry)))
  })
  return {
    boxes,
    items: itemEntries.map((entry) => entry.item),
    wishlistItems: wishlistEntries.map((entry) => {
      const { box_id: _boxId, ...item } = entry.item
      return item
    }),
    history: sortHistory(itemEntries.concat(wishlistEntries)),
  }
}

async function countCollectionItems(userId: string, rootIds: string[]): Promise<number> {
  const ids = castUuidList(rootIds)
  const rows = await readRows(
    `MATCH (owner:User {id: $userId})
     OPTIONAL CALL (owner) {
       MATCH (root:Box) WHERE root.id IN $ids AND root.user_id = $userId AND (owner)-[:OWNS]->(root)
       MATCH ${SUBTREE}
       WITH DISTINCT b
       MATCH (i:Item)-[:IN_BOX]->(b) WHERE i.user_id = $userId AND i.is_wishlist = false
       RETURN count(DISTINCT i) AS n
     }
     RETURN coalesce(n, 0) AS n`,
    { userId, ids }
  )
  return Number(rows[0]?.n ?? 0)
}

/**
 * Neo4j reads for copy and paste. The caller has run `ensureGraphUser`.
 */
export const neo4jCopySource: CopySource = {
  loadItems,
  loadTrees,
  countCollectionItems,
}

/**
 * `ensureDemoTagIds` for neo4j mode in one statement: create the demo tags the
 * user does not have yet (tags are unique per user and name, as in
 * Postgres), bump the revision when any was created, and return name to id
 * for every demo tag. An existing tag keeps its colour.
 */
export async function ensureGraphDemoTagIds(
  userId: string,
  specs: ReadonlyArray<{ name: string; color: string }>
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (specs.length === 0) return map
  const rows = await writeRows(
    `${LOCK_OWNER}
     CALL (owner) {
       UNWIND $specs AS spec
       OPTIONAL MATCH (existing:Tag {user_id: $userId, name: spec.name}) WHERE (owner)-[:OWNS]->(existing)
       WITH owner, spec, existing
       FOREACH (_ IN CASE WHEN existing IS NULL THEN [1] ELSE [] END |
         CREATE (t:Tag {id: randomUUID(), user_id: $userId, name: spec.name, color: spec.color,
           created_at: datetime(), updated_at: datetime()})
         CREATE (owner)-[:OWNS]->(t))
       RETURN count(CASE WHEN existing IS NULL THEN 1 END) AS created
     }
     FOREACH (_ IN CASE WHEN created > 0 THEN [1] ELSE [] END |
       SET owner.sharing_revision = coalesce(owner.sharing_revision, 0) + 1)
     WITH owner
     RETURN COLLECT {
       MATCH (owner)-[:OWNS]->(t:Tag) WHERE t.user_id = $userId AND t.name IN $names
       RETURN {name: t.name, id: t.id}
     } AS tags`,
    { userId, specs: specs.map((spec) => ({ name: spec.name, color: spec.color })), names: specs.map((spec) => spec.name) }
  )
  if (rows.length === 0) throw new GraphUserMissingError(userId)
  const tags = (rows[0].tags as { name: string; id: string }[]) ?? []
  // The Supabase path fills the map in spec order.
  specs.forEach((spec) => {
    const tag = tags.find((candidate) => candidate.name === spec.name)
    if (tag) map.set(spec.name, tag.id)
  })
  return map
}
