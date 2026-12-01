import { ITEM_WITH_EMBEDS_RETURN, mapBox, mapItemWithEmbeds, mapTag } from "@/lib/graph/mappers"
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

/** One item with its box ids, photos and tags as a map, for use inside `COLLECT {}`. Item bound to `i`. */
const ITEM_WITH_EMBEDS_MAP = `{
    i: i,
    box_id: COLLECT { MATCH (i)-[:IN_BOX]->(x:Box) RETURN x.id }[0],
    wishlist_target_box_id: COLLECT { MATCH (i)-[:WISHLIST_FOR]->(x:Box) RETURN x.id }[0],
    photos: COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p ORDER BY p.uploaded_at, p.id },
    tags: COLLECT { MATCH (i)-[:TAGGED]->(t:Tag) RETURN t ORDER BY t.name, t.id }
  }`

const ROOT_BOXES = `COLLECT { MATCH (u)-[:ROOT_BOX]->(b:Box {user_id: $userId}) RETURN b ORDER BY b.position, b.id } AS boxes`

const ROOT_LOAD = `
  MATCH (u:User {id: $userId})
  RETURN ${ROOT_BOXES},
    COLLECT {
      MATCH (u)-[:ROOT_ITEM]->(i:Item {user_id: $userId})
      WHERE i.is_wishlist = false
      RETURN ${ITEM_WITH_EMBEDS_MAP} AS item ORDER BY item.i.position, item.i.id
    } AS items,
    COLLECT { MATCH (u)-[:OWNS]->(t:Tag) RETURN t } AS tags,
    ${TREE_COUNTS}`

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
  ${ITEM_WITH_EMBEDS_RETURN}
  ORDER BY i.position, i.id`

const BOX_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(:Box {id: $boxId})<-[:IN_BOX]-(i:Item {user_id: $userId})
  WHERE i.is_wishlist = false AND ${SEARCH_FILTER}
  ${ITEM_WITH_EMBEDS_RETURN}
  ORDER BY i.position, i.id`

const WISHLIST_FOR_BOX = `
  MATCH (:User {id: $userId})-[:OWNS]->(:Box {id: $boxId})<-[:WISHLIST_FOR]-(i:Item {user_id: $userId})
  WHERE i.is_wishlist = true
  ${ITEM_WITH_EMBEDS_RETURN}
  ORDER BY i.created_at DESC, i.id`

const TAGS = `MATCH (:User {id: $userId})-[:OWNS]->(t:Tag) RETURN t`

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
      const [row] = await readRows(ROOT_LOAD, { userId })
      return {
        boxes: readBoxes(row, null),
        items: ((row?.items as GraphRow[] | null) ?? []).map((item) => mapItemWithEmbeds(item) as ItemRow),
        tags: ((row?.tags as unknown[] | null) ?? []).map((tag) => mapTag(tag) as unknown as TagRow),
        ...readFolderCounts(row),
      }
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
      return rows.map((row) => mapItemWithEmbeds(row) as ItemRow)
    },

    async listWishlistForBox(userId, boxId) {
      const rows = await readRows(WISHLIST_FOR_BOX, { userId, boxId: lower(boxId) })
      return rows.map((row) => mapItemWithEmbeds(row) as ItemRow)
    },

    async listTags(userId) {
      const rows = await readRows(TAGS, { userId })
      return rows.map((row) => mapTag(row.t) as unknown as TagRow)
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
