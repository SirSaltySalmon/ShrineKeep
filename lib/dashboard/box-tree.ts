import {
  ROOT_BOX_SCOPE,
  countChildBoxesByParent,
  countDescendantsById,
  normalizeBox,
} from "@/lib/sharing/box-editor"
import type { Box } from "@/lib/types"

/**
 * The owner's whole box tree, loaded once.
 *
 * The dashboard reads every box the owner has in one request (`loadBoxTree`)
 * and works out each folder's boxes, the box counts and the breadcrumb chain
 * from it in the browser, so moving between boxes asks the server for nothing.
 * A collection with more than `BOX_TREE_MAX_BOXES` boxes is not loaded this
 * way: the dashboard then reads folder by folder, as before.
 *
 * Pure and dependency-free apart from the box helpers it shares with the
 * per-folder reads (`countDescendantsById`, `countChildBoxesByParent`), so a
 * count worked out here is the number those reads give.
 */

/** Most boxes the tree is loaded for. Past it the server answers "too large" and reads nothing. */
export const BOX_TREE_MAX_BOXES = 5_000

/** The tree as the dashboard caches it: rows normalized once, when loaded. */
export interface BoxTree {
  /**
   * The owner's `sharing_revision` when the tree was read, or null when it is
   * not known. Every box write raises it, so sending it back lets the server
   * answer "unchanged" without reading the boxes again.
   */
  revision: string | null
  /** Every box the owner has, normalized (`normalizeBox`: `sharing` worked out from the columns). */
  boxes: Box[]
}

/** What a tree read returns. Rows are as the store gives them (`select *`), not normalized. */
export type BoxTreeResult<Row = Box> =
  | { status: "ok"; revision: string | null; boxes: Row[] }
  /** The caller already holds this revision: nothing was read. */
  | { status: "unchanged" }
  /** More than `BOX_TREE_MAX_BOXES` boxes: nothing was read. */
  | { status: "too-large" }

/** What `GET /api/data/dashboard/tree` answers. */
export type BoxTreeResponse<Row = Box> =
  | { tree: { revision: string | null; boxes: Row[] } }
  | { tooLarge: true }
  | { unchanged: true }

/** A tree read's result as the route sends it. */
export function boxTreeResponse<Row>(result: BoxTreeResult<Row>): BoxTreeResponse<Row> {
  if (result.status === "unchanged") return { unchanged: true }
  if (result.status === "too-large") return { tooLarge: true }
  return { tree: { revision: result.revision, boxes: result.boxes } }
}

/** The route's answer back as a tree read's result. Throws on anything else. */
export function boxTreeResultFromResponse<Row>(body: unknown): BoxTreeResult<Row> {
  const answer = (body ?? {}) as Partial<{ tree: { revision?: unknown; boxes?: unknown }; tooLarge: unknown; unchanged: unknown }>
  if (answer.unchanged === true) return { status: "unchanged" }
  if (answer.tooLarge === true) return { status: "too-large" }
  if (!answer.tree || !Array.isArray(answer.tree.boxes)) throw new Error("Failed to load box tree")
  const revision = answer.tree.revision
  return {
    status: "ok",
    revision: typeof revision === "string" ? revision : null,
    boxes: answer.tree.boxes as Row[],
  }
}

/** Normalize freshly read rows into the tree the dashboard caches. Called once per read. */
export function buildBoxTree(rows: readonly Box[], revision: string | null): BoxTree {
  return { revision, boxes: rows.map((row) => normalizeBox(row)) }
}

/**
 * The order boxes are shown in within a folder: `position` (boxes without one
 * last), then `created_at`, then `id`, so the order is the same on every read.
 * Timestamps compare as text, which orders PostgREST's `+00:00` form correctly.
 */
export function compareBoxes(
  a: { id: string; position?: number | null; created_at?: string | null },
  b: { id: string; position?: number | null; created_at?: string | null }
): number {
  const pa = a.position ?? null
  const pb = b.position ?? null
  if (pa !== pb) {
    if (pa === null) return 1
    if (pb === null) return -1
    return pa < pb ? -1 : 1
  }
  const ca = a.created_at ?? ""
  const cb = b.created_at ?? ""
  if (ca !== cb) return ca < cb ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** A tree arranged for lookups. Derived rows are made once per tree and reused. */
export interface BoxTreeIndex {
  revision: string | null
  /** Every box by id, with `descendant_count` set. */
  byId: ReadonlyMap<string, Box>
  /** Descendant count of every box (`countDescendantsById`): every box has a key. */
  descendantCounts: Record<string, number>
  /** Direct child-box counts (`countChildBoxesByParent`): `root` always, other boxes only when non-zero. */
  childBoxCounts: Record<string, number>
  /** Child boxes by parent id (`ROOT_BOX_SCOPE` for the top level), in folder order. */
  childrenByParent: ReadonlyMap<string, readonly Box[]>
}

const NO_BOXES: Box[] = []
const indexes = new WeakMap<BoxTree, BoxTreeIndex>()

/**
 * Index a tree. The same tree object always gives the same index, so each
 * folder's list keeps its identity between renders. Only `descendant_count`
 * is set on the rows here: the rest, `sharing` included, is the cached row as
 * it stands, so an optimistic patch of it shows through.
 */
export function indexBoxTree(tree: BoxTree): BoxTreeIndex {
  const existing = indexes.get(tree)
  if (existing) return existing

  const descendantCounts = countDescendantsById(tree.boxes)
  const childBoxCounts = countChildBoxesByParent(tree.boxes)
  const byId = new Map<string, Box>()
  const childrenByParent = new Map<string, Box[]>()
  tree.boxes.forEach((row) => {
    const box = { ...row, descendant_count: descendantCounts[row.id] ?? 0 }
    byId.set(box.id, box)
    const parent = box.parent_box_id || ROOT_BOX_SCOPE
    const siblings = childrenByParent.get(parent)
    if (siblings) siblings.push(box)
    else childrenByParent.set(parent, [box])
  })
  childrenByParent.forEach((siblings) => siblings.sort(compareBoxes))

  const index: BoxTreeIndex = { revision: tree.revision, byId, descendantCounts, childBoxCounts, childrenByParent }
  indexes.set(tree, index)
  return index
}

/** The boxes directly inside a folder (`ROOT_BOX_SCOPE` or null for the top level), in folder order. */
export function boxTreeFolder(index: BoxTreeIndex, boxId: string | null): readonly Box[] {
  return index.childrenByParent.get(boxId ?? ROOT_BOX_SCOPE) ?? NO_BOXES
}

/**
 * The chain from the top level down to `boxId`, root first, as the breadcrumbs
 * show it. Empty for a box the tree does not hold. A cycle in the parents
 * stops the walk instead of looping.
 */
export function boxTreePath(index: BoxTreeIndex, boxId: string | null): Box[] {
  const path: Box[] = []
  const seen = new Set<string>()
  let current = boxId ? index.byId.get(boxId) : undefined
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = current.parent_box_id ? index.byId.get(current.parent_box_id) : undefined
  }
  return path
}
