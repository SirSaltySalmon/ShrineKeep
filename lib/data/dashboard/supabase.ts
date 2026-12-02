import type { SupabaseClient } from "@supabase/supabase-js"
import { BOX_TREE_MAX_BOXES, compareBoxes, type BoxTreeResult } from "@/lib/dashboard/box-tree"
import { countChildBoxesByParent, countDescendantsById } from "@/lib/sharing/box-editor"
import type { Box } from "@/lib/types"
import type { BoxRow, DashboardData, FolderBoxes, ItemRow, TagRow } from "./types"

/** The embedded select the dashboard uses for items: photos and tags in one request. */
export const ITEM_WITH_EMBEDS_SELECT = `
        *,
        photos (*),
        item_tags (
          tag:tags (*)
        )
      `

/**
 * Today's dashboard queries, moved here unchanged. Used by the browser in
 * supabase mode (RLS applies through the signed-in client) and by the server
 * render.
 */
export function createSupabaseDashboard(supabase: SupabaseClient): DashboardData {
  return {
    async loadRoot(userId) {
      // The whole box tree gives the root's boxes and every count, and is handed to the browser
      // as is. A failed read throws: the server render then shows an empty dashboard and says so.
      const [tree, items, tags] = await Promise.all([
        loadSupabaseBoxTree(supabase, userId),
        supabase
          .from("items")
          .select(ITEM_WITH_EMBEDS_SELECT)
          .eq("user_id", userId)
          .eq("is_wishlist", false)
          .is("box_id", null)
          .order("position", { ascending: true }),
        supabase.from("tags").select("*").eq("user_id", userId),
      ])
      if (items.error) throw items.error
      if (tags.error) throw tags.error
      const loose = {
        items: (items.data ?? []) as ItemRow[],
        tags: (tags.data ?? []) as TagRow[],
      }
      if (tree.status === "ok") {
        return {
          boxes: tree.boxes.filter((box) => !box.parent_box_id).sort(compareBoxes),
          ...loose,
          descendantCounts: countDescendantsById(tree.boxes),
          childBoxCounts: countChildBoxesByParent(tree.boxes),
          boxTree: { revision: tree.revision, boxes: tree.boxes },
        }
      }

      // Too many boxes for one tree: the root's boxes and the id/parent pairs, as before.
      const [rootBoxes, pairs] = await Promise.all([
        supabase
          .from("boxes")
          .select("*")
          .eq("user_id", userId)
          .is("parent_box_id", null)
          .order("position", { ascending: true }),
        supabase.from("boxes").select("id, parent_box_id").eq("user_id", userId),
      ])
      if (rootBoxes.error) throw rootBoxes.error
      if (pairs.error) throw pairs.error
      return {
        boxes: (rootBoxes.data ?? []) as BoxRow[],
        ...loose,
        descendantCounts: countDescendantsById(pairs.data ?? []),
        childBoxCounts: countChildBoxesByParent(pairs.data ?? []),
        boxTree: null,
      }
    },

    async listFolderBoxes(userId, parentBoxId): Promise<FolderBoxes> {
      let query = supabase.from("boxes").select("*").eq("user_id", userId)
      if (parentBoxId) {
        query = query.eq("parent_box_id", parentBoxId)
      } else {
        query = query.is("parent_box_id", null)
      }
      const [folder, tree] = await Promise.all([
        query.order("position", { ascending: true }),
        supabase.from("boxes").select("id, parent_box_id").eq("user_id", userId),
      ])
      if (folder.error) throw folder.error
      if (tree.error) throw tree.error
      return {
        boxes: (folder.data ?? []) as BoxRow[],
        descendantCounts: countDescendantsById(tree.data ?? []),
        childBoxCounts: countChildBoxesByParent(tree.data ?? []),
      }
    },

    async listFolderItems(userId, boxId, search) {
      let query = supabase
        .from("items")
        .select(ITEM_WITH_EMBEDS_SELECT)
        .eq("user_id", userId)
        .eq("is_wishlist", false)
      if (boxId) {
        query = query.eq("box_id", boxId)
      } else {
        query = query.is("box_id", null)
      }
      if (search) {
        query = query.or(`name.ilike.%${search}%,description.ilike.%${search}%`)
      }
      const { data, error } = await query.order("position", { ascending: true })
      if (error) throw error
      return (data ?? []) as ItemRow[]
    },

    async listWishlistForBox(userId, boxId) {
      const { data, error } = await supabase
        .from("items")
        .select(ITEM_WITH_EMBEDS_SELECT)
        .eq("user_id", userId)
        .eq("is_wishlist", true)
        .eq("wishlist_target_box_id", boxId)
        .order("created_at", { ascending: false })
      if (error) throw error
      return (data ?? []) as ItemRow[]
    },

    async listTags(userId) {
      const { data, error } = await supabase.from("tags").select("*").eq("user_id", userId)
      if (error) throw error
      return (data ?? []) as TagRow[]
    },

    async getBoxPath(_userId, boxId) {
      return (await loadBoxPathFromSupabase(supabase, boxId)) ?? []
    },

    async loadBoxTree(userId, haveRevision) {
      return loadSupabaseBoxTree(supabase, userId, haveRevision)
    },
  }
}

/**
 * The breadcrumb chain as the browser has always loaded it: one request per
 * level, walking up through `parent_box_id` (RLS decides what is visible).
 * Returns null when `shouldStop` turns true between levels, so a superseded
 * load can bail out without publishing a stale chain.
 */
export async function loadBoxPathFromSupabase(
  supabase: SupabaseClient,
  boxId: string | null,
  shouldStop: () => boolean = () => false
): Promise<Box[] | null> {
  const boxes: Box[] = []
  let currentId: string | null = boxId

  while (currentId) {
    const { data } = (await supabase
      .from("boxes")
      .select("*")
      .eq("id", currentId)
      .single()) as { data: Box | null }
    if (shouldStop()) return null

    if (data) {
      boxes.unshift(data)
      currentId = data.parent_box_id || null
    } else {
      break
    }
  }
  return boxes
}

/** Rows per box-tree request. PostgREST's default cap is the same. */
const BOX_TREE_PAGE = 1000

/** The owner's `sharing_revision` as text, or null when it cannot be read. Never throws: the revision only saves work. */
async function readSharingRevision(supabase: SupabaseClient, userId: string): Promise<string | null> {
  try {
    const { data, error } = await supabase.from("users").select("sharing_revision").eq("id", userId)
    const value = error ? null : (data as { sharing_revision?: unknown }[] | null)?.[0]?.sharing_revision
    return value === null || value === undefined ? null : String(value)
  } catch {
    return null
  }
}

/** Options of `loadSupabaseBoxTree`. */
export interface LoadSupabaseBoxTreeOptions {
  /** False skips the `dashboard_box_tree` SQL function and reads in two steps, as a project without it does. */
  rpc?: boolean
}

/** What the `dashboard_box_tree` SQL function answers. */
interface BoxTreeRpcAnswer {
  unchanged?: boolean
  too_large?: boolean
  revision?: string | null
  boxes?: BoxRow[]
}

/**
 * The codes that mean "read in two steps instead": PostgREST's and Postgres's
 * for a function that does not exist (the migration has not been applied), and
 * the function's own for a caller with no user (a service-role client, which
 * the two-step read serves by filtering on `userId`).
 */
function shouldReadInTwoSteps(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "PGRST202" || code === "42883" || code === "28000"
}

/**
 * Every box the user owns (`select *`), by `position`, `created_at`, `id`,
 * with the owner's revision.
 *
 * One round trip through the `dashboard_box_tree` SQL function, which reads
 * the revision and the boxes from a single snapshot. When `haveRevision` is
 * still current it answers "unchanged" and the boxes are not read; past
 * `maxBoxes` it answers "too large" after counting.
 *
 * Without that function (or for a caller it refuses) the same is read in two
 * steps, `loadSupabaseBoxTreeInTwoSteps`. Throws when a read fails.
 */
export async function loadSupabaseBoxTree(
  supabase: SupabaseClient,
  userId: string,
  haveRevision: string | null = null,
  maxBoxes: number = BOX_TREE_MAX_BOXES,
  options: LoadSupabaseBoxTreeOptions = {}
): Promise<BoxTreeResult<BoxRow>> {
  const rpc = (supabase as unknown as { rpc?: unknown }).rpc
  if (options.rpc !== false && typeof rpc === "function") {
    const { data, error } = await (
      supabase as unknown as {
        rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>
      }
    ).rpc("dashboard_box_tree", {
      // The parameter is a Postgres integer.
      p_max_boxes: Math.min(maxBoxes, 2_000_000_000),
      p_have_revision: haveRevision,
    })
    if (!error) {
      const answer = (data ?? {}) as BoxTreeRpcAnswer
      if (answer.unchanged) return { status: "unchanged" }
      if (answer.too_large) return { status: "too-large" }
      return { status: "ok", revision: answer.revision ?? null, boxes: answer.boxes ?? [] }
    }
    if (!shouldReadInTwoSteps(error)) throw error
  }
  return loadSupabaseBoxTreeInTwoSteps(supabase, userId, haveRevision, maxBoxes)
}

/**
 * `loadSupabaseBoxTree` through PostgREST's table reads: the revision, then
 * the boxes.
 *
 * The owner's revision is read first, so a write that lands during the read
 * can only make the tree look older than it is (the next read then fetches it
 * again), never newer. When it equals `haveRevision` nothing else is read.
 *
 * The first page asks for the exact count: past `maxBoxes` nothing more is
 * read, and otherwise the remaining pages are read in parallel, stepping by
 * what the server actually returned per page. The order ends with `id`, so the
 * pages do not overlap. Throws when a box read fails.
 */
async function loadSupabaseBoxTreeInTwoSteps(
  supabase: SupabaseClient,
  userId: string,
  haveRevision: string | null,
  maxBoxes: number
): Promise<BoxTreeResult<BoxRow>> {
  const revision = await readSharingRevision(supabase, userId)
  if (haveRevision && revision === haveRevision) return { status: "unchanged" }
  const finish = (tree: BoxTreePages["tree"], at: string | null): BoxTreeResult<BoxRow> =>
    tree.status === "ok" ? { status: "ok", revision: at, boxes: tree.boxes } : tree
  const result = await readBoxTreePages(supabase, userId, maxBoxes)
  if (result.pages <= 1 || revision === null) return finish(result.tree, revision)
  // Pages are read by offset: a box written between them can shift another out of every page.
  // When the revision moved during the read, read once more; that read is then at least as new.
  const after = await readSharingRevision(supabase, userId)
  if (after === revision) return finish(result.tree, revision)
  return finish((await readBoxTreePages(supabase, userId, maxBoxes)).tree, after)
}

interface BoxTreePages {
  tree: { status: "ok"; boxes: BoxRow[] } | { status: "too-large" }
  /** Box requests made. */
  pages: number
}

/** The box rows of `loadSupabaseBoxTreeInTwoSteps`, and how many requests they took. */
async function readBoxTreePages(
  supabase: SupabaseClient,
  userId: string,
  maxBoxes: number
): Promise<BoxTreePages> {
  const page = (from: number, to: number, count?: "exact") =>
    supabase
      .from("boxes")
      .select("*", count ? { count } : undefined)
      .eq("user_id", userId)
      .order("position", { ascending: true })
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)

  const first = await page(0, BOX_TREE_PAGE - 1, "exact")
  if (first.error) throw first.error
  const rows = (first.data ?? []) as BoxRow[]
  let pages = 1
  if (typeof first.count === "number" && first.count > maxBoxes) return { tree: { status: "too-large" }, pages }

  if (typeof first.count === "number") {
    const step = rows.length > 0 ? rows.length : BOX_TREE_PAGE
    const starts: number[] = []
    for (let from = rows.length; from < first.count; from += step) starts.push(from)
    const rest = await Promise.all(starts.map((from) => page(from, from + step - 1)))
    pages += rest.length
    rest.forEach((next) => {
      if (next.error) throw next.error
      ;((next.data ?? []) as BoxRow[]).forEach((row) => rows.push(row))
    })
  } else {
    // No count came back: read on until a short page.
    for (let last = rows.length; last > 0 && rows.length <= maxBoxes; ) {
      const next = await page(rows.length, rows.length + last - 1)
      pages++
      if (next.error) throw next.error
      const more = (next.data ?? []) as BoxRow[]
      more.forEach((row) => rows.push(row))
      if (more.length < last) break
    }
    if (rows.length > maxBoxes) return { tree: { status: "too-large" }, pages }
  }

  // A box inserted during the read can shift another into two pages.
  const seen = new Set<string>()
  const boxes = rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)))
  return { tree: { status: "ok", boxes }, pages }
}
