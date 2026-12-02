import {
  ITEM_WITH_EMBEDS_PLAIN_COLUMNS,
  ITEM_WITH_EMBEDS_PLAIN_RETURN,
  mapBox,
  mapBoxPlain,
  mapItemWithEmbedsPlain,
  mapTagPlain,
  plainProjection,
} from "@/lib/graph/mappers"
import { byPositionThenId } from "@/lib/graph/rows"
import { GraphUserMissingError, readRows, type GraphRow } from "@/lib/graph/tx"
import { BOX_TREE_MAX_BOXES, compareBoxes } from "@/lib/dashboard/box-tree"
import { searchRegexes } from "@/lib/data/search/postgrest-ilike"
import type { BoxRow, DashboardData, FolderBoxes, ItemRow, TagRow } from "./types"

/*
 * Every statement starts from `(:User {id: $userId})` and checks `user_id` on
 * the nodes it returns: there is no RLS behind these queries. Each operation
 * is one auto-committed statement (one round trip).
 */

/**
 * Appended to a statement with the user bound to `u`: the counts the dashboard
 * derives from the whole box tree, computed in the database so the tree never
 * leaves it. One `[id, descendants, children]` triple per owned box.
 */
const TREE_COUNTS = `
  COLLECT {
    MATCH (u)-[:OWNS]->(b:Box)
    RETURN [b.id, COUNT { MATCH (b)<-[:CHILD_OF]-+(:Box {user_id: $userId}) }, COUNT { MATCH (b)<-[:CHILD_OF]-(:Box {user_id: $userId}) }]
  } AS tree_counts,
  COUNT { MATCH (u)-[:ROOT_BOX]->(:Box {user_id: $userId}) } AS root_children`

const ROOT_BOXES = `COLLECT { MATCH (u)-[:ROOT_BOX]->(b:Box {user_id: $userId}) RETURN b ORDER BY b.position, b.id } AS boxes`

/** The columns of a `ROOT_LOAD` row that only `count` and `root` rows fill. */
const NO_COUNTS = "null AS id, null AS descendants, null AS children"

/** The columns of a `ROOT_LOAD` row that only `item` rows fill, after `item`. */
const NO_EMBEDS = "null AS box_id, null AS wishlist_target_box_id, null AS photos, null AS tags"

/**
 * The dashboard root as one row per thing, tagged by `kind`, so a large
 * collection never arrives as one huge record (see "Plain-value variants" in
 * lib/graph/mappers.ts):
 * - `box`: a top-level box (`item` is its plain map);
 * - `item`: a loose collection item with its embeds (`ITEM_WITH_EMBEDS_PLAIN_COLUMNS`);
 * - `tag`: one of the user's tags;
 * - `count`: an owned box's descendant and direct child box counts, so the
 *   tree never leaves the database;
 * - `root`: one row, the number of top-level boxes in `children`.
 * Rows come in no particular order; `loadRoot` sorts them.
 */
const ROOT_LOAD = `
  MATCH (u:User {id: $userId})
  CALL (u) {
    MATCH (u)-[:ROOT_BOX]->(b:Box {user_id: $userId})
    RETURN 'box' AS kind, ${plainProjection("b", "Box")} AS item, ${NO_EMBEDS}, ${NO_COUNTS}
    UNION ALL
    MATCH (u)-[:ROOT_ITEM]->(i:Item {user_id: $userId})
    WHERE i.is_wishlist = false
    RETURN 'item' AS kind, ${ITEM_WITH_EMBEDS_PLAIN_COLUMNS}, ${NO_COUNTS}
    UNION ALL
    MATCH (u)-[:OWNS]->(t:Tag)
    RETURN 'tag' AS kind, ${plainProjection("t", "Tag")} AS item, ${NO_EMBEDS}, ${NO_COUNTS}
    UNION ALL
    MATCH (u)-[:OWNS]->(b:Box)
    RETURN 'count' AS kind, null AS item, ${NO_EMBEDS},
      b.id AS id,
      COUNT { MATCH (b)<-[:CHILD_OF]-+(:Box {user_id: $userId}) } AS descendants,
      COUNT { MATCH (b)<-[:CHILD_OF]-(:Box {user_id: $userId}) } AS children
    UNION ALL
    RETURN 'root' AS kind, null AS item, ${NO_EMBEDS},
      null AS id, null AS descendants, COUNT { MATCH (u)-[:ROOT_BOX]->(:Box {user_id: $userId}) } AS children
  }
  RETURN kind, item, box_id, wishlist_target_box_id, photos, tags, id, descendants, children`

const ROOT_FOLDER_BOXES = `
  MATCH (u:User {id: $userId})
  RETURN ${ROOT_BOXES}, ${TREE_COUNTS}`

const CHILD_FOLDER_BOXES = `
  MATCH (u:User {id: $userId})
  RETURN COLLECT {
      MATCH (u)-[:OWNS]->(:Box {id: $parentBoxId})<-[:CHILD_OF]-(b:Box {user_id: $userId})
      RETURN b ORDER BY b.position, b.id
    } AS boxes,
    ${TREE_COUNTS}`

/** The folder search sends the same unescaped text to PostgREST as the search page does, so it matches the same way: see lib/data/search/postgrest-ilike.ts. */
const SEARCH_FILTER = `($namePatterns IS NULL
      OR any(pattern IN $namePatterns WHERE i.name =~ pattern)
      OR any(pattern IN $descriptionPatterns WHERE i.description =~ pattern))`

const ROOT_ITEMS = `
  MATCH (:User {id: $userId})-[:ROOT_ITEM]->(i:Item {user_id: $userId})
  WHERE i.is_wishlist = false AND ${SEARCH_FILTER}
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.position, i.id`

const BOX_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(:Box {id: $boxId})<-[:IN_BOX]-(i:Item {user_id: $userId})
  WHERE i.is_wishlist = false AND ${SEARCH_FILTER}
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.position, i.id`

const WISHLIST_FOR_BOX = `
  MATCH (:User {id: $userId})-[:OWNS]->(:Box {id: $boxId})<-[:WISHLIST_FOR]-(i:Item {user_id: $userId})
  WHERE i.is_wishlist = true
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.created_at DESC, i.id`

const TAGS = `MATCH (:User {id: $userId})-[:OWNS]->(t:Tag) RETURN ${plainProjection("t", "Tag")} AS t`

/** The chain from the top-level box down to `$boxId`, root first, in one traversal. */
const BOX_PATH = `
  MATCH (:User {id: $userId})-[:OWNS]->(current:Box {id: $boxId})
  MATCH p = (current)-[:CHILD_OF]->*(top:Box)
  WHERE NOT EXISTS { MATCH (top)-[:CHILD_OF]->(:Box) } AND all(n IN nodes(p) WHERE n.user_id = $userId)
  WITH nodes(p) AS chain LIMIT 1
  UNWIND range(size(chain) - 1, 0, -1) AS idx
  RETURN chain[idx] AS b, CASE WHEN idx + 1 < size(chain) THEN chain[idx + 1].id ELSE null END AS parent_box_id, idx
  ORDER BY idx DESC`

/**
 * The whole box tree (`loadBoxTree`), shaped like `GRAPH_STATS_SNAPSHOT_QUERY`
 * and stopping as early as it can:
 *
 * 1. the owner's revision, compared with `$have`: a caller that already holds
 *    it costs one indexed lookup;
 * 2. a count of the owner's boxes: a tree over `$maxBoxes` costs the count;
 * 3. one row per box with its parent's id. Never one `collect()` of every box:
 *    the JavaScript driver takes far longer to decode one huge record than the
 *    same data as many small ones.
 *
 * The first row (`b` null) always carries the revision, the count and the
 * outcome, so an owner with no boxes still gets an answer.
 */
export const GRAPH_BOX_TREE_QUERY = `MATCH (owner:User {id: $userId})
     WITH owner, toString(coalesce(owner.sharing_revision, 0)) AS revision
     WITH owner, revision, ($have IS NOT NULL AND revision = $have) AS unchanged
     CALL (owner, unchanged) {
       UNWIND CASE WHEN unchanged THEN [] ELSE [1] END AS go
       MATCH (owner)-[:OWNS]->(b:Box)
       WHERE b.user_id = $userId
       RETURN count(b) AS total
     }
     WITH owner, revision, unchanged, total, (NOT unchanged AND total <= $maxBoxes) AS reading
     CALL (owner, reading) {
       RETURN null AS b, null AS parent_id
       UNION ALL
       UNWIND CASE WHEN reading THEN [1] ELSE [] END AS go
       MATCH (owner)-[:OWNS]->(b:Box)
       WHERE b.user_id = $userId
       OPTIONAL MATCH (b)-[:CHILD_OF]->(parent:Box)
       WHERE parent.user_id = $userId
       RETURN b, parent.id AS parent_id
     }
     RETURN revision, unchanged, total, b, parent_id`

/** How long the tree read may run on the server before it gives up. */
export const BOX_TREE_READ_TIMEOUT_MS = 10_000

/**
 * Superseded for queries by `searchRegexes` (lib/data/search/postgrest-ilike.ts), which also reproduces how
 * PostgREST parses the unescaped term; kept for callers and tests that use the simple form.
 *
 * A PostgreSQL `ILIKE '%term%'` as a Java regex (Neo4j `=~` matches the whole
 * string): `%` (and PostgREST's `*`) is any run, `_` any one character, a
 * backslash escapes the next character, everything else is literal.
 */
export function ilikeContainsPattern(term: string): string {
  let out = ""
  for (let index = 0; index < term.length; index++) {
    const ch = term.charAt(index)
    if (ch === "%" || ch === "*") out += ".*"
    else if (ch === "_") out += "."
    else if (ch === "\\" && index + 1 < term.length) {
      index++
      out += escapeRegex(term.charAt(index))
    } else out += escapeRegex(ch)
  }
  return `(?siu).*${out}.*`
}

/** Graph ids are stored lower-case and compared exactly; Postgres compares uuids without regard to case. */
function lower(id: string): string {
  return id.toLowerCase()
}

function escapeRegex(ch: string): string {
  return /[.*+?^${}()|[\]\\\-]/.test(ch) ? `\\${ch}` : ch
}

function readFolderCounts(row: GraphRow | undefined): Omit<FolderBoxes, "boxes"> {
  const descendantCounts: Record<string, number> = {}
  const childBoxCounts: Record<string, number> = { root: Number(row?.root_children ?? 0) }
  const triples = ((row?.tree_counts as unknown[] | null) ?? []) as [string, number, number][]
  triples.forEach(([id, descendants, children]) => {
    descendantCounts[id] = Number(descendants)
    if (Number(children) > 0) childBoxCounts[id] = Number(children)
  })
  return { descendantCounts, childBoxCounts }
}

function readBoxes(row: GraphRow | undefined, parentBoxId: string | null): BoxRow[] {
  return ((row?.boxes as unknown[] | null) ?? []).map((node) => mapBox(node, parentBoxId) as unknown as BoxRow)
}

export function createGraphDashboard(): DashboardData {
  return {
    async loadRoot(userId) {
      const rows = await readRows(ROOT_LOAD, { userId })
      const boxes: BoxRow[] = []
      const items: ItemRow[] = []
      const tags: TagRow[] = []
      const descendantCounts: Record<string, number> = {}
      const childBoxCounts: Record<string, number> = { root: 0 }
      rows.forEach((row) => {
        if (row.kind === "box") boxes.push(mapBoxPlain(row.item, null) as unknown as BoxRow)
        else if (row.kind === "item") items.push(mapItemWithEmbedsPlain(row) as ItemRow)
        else if (row.kind === "tag") tags.push(mapTagPlain(row.item) as unknown as TagRow)
        else if (row.kind === "count") {
          const id = row.id as string
          descendantCounts[id] = Number(row.descendants)
          if (Number(row.children) > 0) childBoxCounts[id] = Number(row.children)
        } else if (row.kind === "root") childBoxCounts.root = Number(row.children ?? 0)
      })
      // Position (nulls last), then id: the order the Supabase path asks for, with a stable tie-break.
      boxes.sort(byPositionThenId)
      items.sort(byPositionThenId)
      return { boxes, items, tags, descendantCounts, childBoxCounts }
    },

    async listFolderBoxes(userId, parentBoxId) {
      const [row] = parentBoxId
        ? await readRows(CHILD_FOLDER_BOXES, { userId, parentBoxId: lower(parentBoxId) })
        : await readRows(ROOT_FOLDER_BOXES, { userId })
      return { boxes: readBoxes(row, parentBoxId), ...readFolderCounts(row) }
    },

    async listFolderItems(userId, boxId, search) {
      const regexes = searchRegexes(search)
      const namePatterns = regexes ? regexes.name : null
      const descriptionPatterns = regexes ? regexes.description : []
      const rows = boxId
        ? await readRows(BOX_ITEMS, { userId, boxId: lower(boxId), namePatterns, descriptionPatterns })
        : await readRows(ROOT_ITEMS, { userId, namePatterns, descriptionPatterns })
      return rows.map((row) => mapItemWithEmbedsPlain(row) as ItemRow)
    },

    async listWishlistForBox(userId, boxId) {
      const rows = await readRows(WISHLIST_FOR_BOX, { userId, boxId: lower(boxId) })
      return rows.map((row) => mapItemWithEmbedsPlain(row) as ItemRow)
    },

    async listTags(userId) {
      const rows = await readRows(TAGS, { userId })
      return rows.map((row) => mapTagPlain(row.t) as unknown as TagRow)
    },

    async getBoxPath(userId, boxId) {
      const rows = await readRows(BOX_PATH, { userId, boxId: lower(boxId) })
      return rows.map((row) => mapBox(row.b, row.parent_box_id) as unknown as BoxRow)
    },

    async loadBoxTree(userId, haveRevision = null) {
      const rows = await readRows(
        GRAPH_BOX_TREE_QUERY,
        {
          userId,
          have: haveRevision ?? null,
          // The driver sends a whole JavaScript number as a float, which still compares with the count.
          maxBoxes: BOX_TREE_MAX_BOXES,
        },
        { timeoutMs: BOX_TREE_READ_TIMEOUT_MS }
      )
      if (rows.length === 0) throw new GraphUserMissingError(userId)
      if (rows[0].unchanged === true) return { status: "unchanged" }
      if (Number(rows[0].total ?? 0) > BOX_TREE_MAX_BOXES) return { status: "too-large" }
      const boxes: BoxRow[] = []
      rows.forEach((row) => {
        if (row.b) boxes.push(mapBox(row.b, row.parent_id) as unknown as BoxRow)
      })
      // Rows arrive in no particular order; this is the order the Supabase read pages in.
      boxes.sort(compareBoxes)
      return { status: "ok", revision: rows[0].revision as string, boxes }
    },
  }
}
