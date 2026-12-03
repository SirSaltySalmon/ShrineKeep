import { randomUUID } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import type { PoolClient } from "pg"
import { expandBoxRefsToTrees, flattenBoxCopyTreesForAtomicPaste } from "../../lib/api/copy-expand"
import { moveBoxes } from "../../lib/api/move-box"
import { getOwnedBoxIdSet } from "../../lib/api/validate-box-ownership"
import { getEffectiveCap, getSubscriptionStatus } from "../../lib/subscription"
import {
  closeLocalPg,
  comparableSnapshot,
  createParityWorld,
  snapshotGraph,
  snapshotPostgres,
  type ParityWorld,
} from "../../lib/graph/testing/world"
import { LOCK_AND_BUMP_OWNER } from "../../lib/graph/tx"
import { defineScenario, type BenchContext, type ContenderName, type Scenario } from "../lib/scenario"
import type { ScaleName } from "../seed/generate"
import { asAppClient, strictLocalSupabase } from "./tree-reads"

/**
 * Box-tree writes: move a subtree, delete a subtree, paste (duplicate) a subtree.
 *
 * The seeded bench users are read by other scenarios at the same time, so each
 * scenario here makes its own scratch user with its own tree in both stores
 * (Postgres first, then the production importer copies it to Neo4j), restores
 * whichever store a timed call changed in `reset`, and removes the user in
 * `teardown`. Before timing, `setup` applies every contender once and checks
 * that each leaves its store in the same state (ids and timestamps aside).
 */

/**
 * Levels below the scratch source box and children per box: 40, 121 and 364 boxes in the
 * subtree that is moved, deleted or pasted. Smaller than the seeded trees on purpose: a
 * Postgres delete costs about 40 ms per box today (see the delete scenario), so larger
 * subtrees would make one timed call take minutes.
 */
const SHAPES: Record<ScaleName, { depth: number; branching: number }> = {
  s: { depth: 3, branching: 3 },
  m: { depth: 4, branching: 3 },
  l: { depth: 5, branching: 3 },
}

/** Timed calls per contender for the write scenarios (each also needs an untimed restore). */
const WRITE_ITERATIONS = 10

type Row = Record<string, unknown>

/** The scratch user's grandfathered item cap: far above any tree here, but not "uncapped", so every paste still counts. */
const SCRATCH_CAP = 1_000_000

interface ScratchTree {
  boxes: Row[]
  items: Row[]
  photos: Row[]
  values: Row[]
  tags: Row[]
  itemTags: Row[]
  sourceId: string
  /** Top-level, narrower than the source tree (friends / private, no financials). */
  narrowId: string
  /** Top-level, public. */
  otherId: string
}

/**
 * A source tree of `SHAPES[scale]` under one top-level box, plus two other top-level
 * boxes. Every box has two collection items, every other box a wishlist item that
 * targets it; each item has a thumbnail photo and a tag, collection items have two
 * value points. Audiences narrow going down and never widen, as the triggers require.
 */
function buildScratchTree(userId: string, scale: ScaleName): ScratchTree {
  const tree: ScratchTree = {
    boxes: [],
    items: [],
    photos: [],
    values: [],
    tags: [],
    itemTags: [],
    sourceId: "",
    narrowId: "",
    otherId: "",
  }
  for (let index = 0; index < 3; index++)
    tree.tags.push({ id: randomUUID(), user_id: userId, name: `scratch-tag-${index}`, color: "blue" })
  const addItems = (box: Row | null, label: string, boxIndex: number) => {
    const owned = box ? 2 : 1
    for (let k = 0; k < owned + 1; k++) {
      const wishlist = k === owned
      if (wishlist && boxIndex % 2 === 1) continue
      const id = randomUUID()
      const value = 10 + ((boxIndex * 7 + k * 3) % 90) + 0.5
      tree.items.push({
        id,
        user_id: userId,
        box_id: wishlist ? null : box ? box.id : null,
        wishlist_target_box_id: wishlist && box ? box.id : null,
        name: `${label} ${wishlist ? "wish" : "item"} ${k}`,
        description: k === 0 ? `  Notes for ${label}  ` : null,
        current_value: wishlist ? null : value,
        acquisition_date: wishlist ? null : `2024-0${1 + (k % 9)}-1${boxIndex % 10}`,
        acquisition_price: wishlist ? null : value - 5,
        is_wishlist: wishlist,
        expected_price: wishlist ? value : null,
        position: wishlist ? 0 : k,
      })
      tree.photos.push({
        id: randomUUID(),
        item_id: id,
        url: `https://example.invalid/${id}/0.jpg`,
        storage_path: `${userId}/items/${id}-0.jpg`,
        is_thumbnail: true,
      })
      tree.itemTags.push({ item_id: id, tag_id: tree.tags[(boxIndex + k) % tree.tags.length].id })
      if (!wishlist) {
        tree.values.push({ id: randomUUID(), item_id: id, value: value - 3, recorded_at: "2024-06-01T10:00:00+00:00" })
        tree.values.push({ id: randomUUID(), item_id: id, value, recorded_at: "2025-06-01T10:00:00+00:00" })
      }
    }
  }
  const addBox = (
    parent: Row | null,
    name: string,
    position: number,
    audience: { collection: string; wishlist: string; financials: boolean }
  ) => {
    const box: Row = {
      id: randomUUID(),
      user_id: userId,
      parent_box_id: parent ? parent.id : null,
      name,
      description: position % 2 === 0 ? `Shelf ${name}` : null,
      position,
      collection_visibility: audience.collection,
      wishlist_visibility: audience.wishlist,
      share_financials: audience.financials,
    }
    tree.boxes.push(box)
    addItems(box, name, tree.boxes.length)
    return box
  }
  const { depth, branching } = SHAPES[scale]
  const open = { collection: "public", wishlist: "public", financials: true }
  const source = addBox(null, "Source", 0, open)
  const grow = (parent: Row, level: number, audience: typeof open) => {
    if (level > depth) return
    for (let index = 0; index < branching; index++) {
      // One child in each family narrows its collection audience, so moves have something to clamp.
      const childAudience =
        index === 1 ? { collection: "friends", wishlist: audience.wishlist, financials: audience.financials } : audience
      const child = addBox(parent, `${parent.name}-${index}`, index, childAudience)
      grow(child, level + 1, childAudience)
    }
  }
  grow(source, 1, open)
  tree.narrowId = addBox(null, "Narrow", 1, { collection: "friends", wishlist: "private", financials: false })
    .id as string
  tree.otherId = addBox(null, "Other", 2, open).id as string
  tree.sourceId = source.id as string
  addItems(null, "Loose", 0)
  return tree
}

/** Insert rows with one round trip: the listed columns come from the JSON, the rest take their defaults. */
async function insertJson(client: PoolClient, table: string, rows: Row[]): Promise<void> {
  if (rows.length === 0) return
  const columns = Object.keys(rows[0]).join(", ")
  await client.query(
    `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
    [JSON.stringify(rows)]
  )
}

/** Run `work` with triggers and foreign-key actions off, as the bench seed does for bulk rows. */
async function withoutTriggers(ctx: BenchContext, work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await ctx.pg.connect()
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL session_replication_role = replica")
    await work(client)
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

/** Everything the restore needs, exactly as Postgres stored it after the scratch tree was built. */
interface SavedCollection {
  boxes: Row[]
  items: Row[]
  itemTags: Row[]
  photos: Row[]
  values: Row[]
}

async function saveCollection(ctx: BenchContext, userId: string): Promise<SavedCollection> {
  const all = async (sql: string) => ((await ctx.sql<{ rows: Row[] }>(sql, [userId]))[0].rows ?? []) as Row[]
  const items = "SELECT id FROM public.items WHERE user_id = $1"
  return {
    boxes: await all("SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]') AS rows FROM public.boxes b WHERE b.user_id = $1"),
    items: await all("SELECT coalesce(jsonb_agg(to_jsonb(i)), '[]') AS rows FROM public.items i WHERE i.user_id = $1"),
    itemTags: await all(
      `SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') AS rows FROM public.item_tags t WHERE t.item_id IN (${items})`
    ),
    photos: await all(
      `SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') AS rows FROM public.photos p WHERE p.item_id IN (${items})`
    ),
    values: await all(
      `SELECT coalesce(jsonb_agg(to_jsonb(v)), '[]') AS rows FROM public.value_history v WHERE v.item_id IN (${items})`
    ),
  }
}

/** Put the scratch user's boxes and items back exactly as saved (ids included). Tags are never changed. */
async function restorePostgres(ctx: BenchContext, userId: string, saved: SavedCollection): Promise<void> {
  await withoutTriggers(ctx, async (client) => {
    const items = "SELECT id FROM public.items WHERE user_id = $1"
    await client.query(`DELETE FROM public.value_history WHERE item_id IN (${items})`, [userId])
    await client.query(`DELETE FROM public.photos WHERE item_id IN (${items})`, [userId])
    await client.query(`DELETE FROM public.item_tags WHERE item_id IN (${items})`, [userId])
    await client.query("DELETE FROM public.items WHERE user_id = $1", [userId])
    await client.query("DELETE FROM public.boxes WHERE user_id = $1", [userId])
    await insertJson(client, "public.boxes", saved.boxes)
    await insertJson(client, "public.items", saved.items)
    await insertJson(client, "public.item_tags", saved.itemTags)
    await insertJson(client, "public.photos", saved.photos)
    await insertJson(client, "public.value_history", saved.values)
  })
}

interface WriteParams {
  world: ParityWorld
  userId: string
  /** supabase-js as the scratch user, failing on max-rows truncation like the read scenarios. */
  client: SupabaseClient
  tree: ScratchTree
  saved: SavedCollection
  /** Which store the last call changed, so `reset` only rebuilds that one. */
  dirty: { pg: boolean; graph: boolean }
}

/** JSON with object keys sorted, so two stores' rows compare equal whatever order their columns come in. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Row
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** A collection snapshot with ids, timestamps and revisions removed and every list in a canonical order. */
function canonical(snapshot: Awaited<ReturnType<typeof snapshotPostgres>>): Record<string, unknown> {
  const comparable = comparableSnapshot(snapshot)
  const out: Record<string, unknown> = {}
  Object.keys(comparable).forEach((key) => {
    const value = comparable[key]
    out[key] = Array.isArray(value) ? value.map(stableJson).sort() : stableJson(value)
  })
  return out
}

const sameState = (a: Record<string, unknown>, b: Record<string, unknown>) => stableJson(a) === stableJson(b)

function firstDifference(left: Record<string, unknown>, right: Record<string, unknown>): string {
  for (const key of Object.keys(left)) {
    const a = left[key]
    const b = right[key]
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return `${key}: ${a.length} vs ${b.length} rows`
      for (let index = 0; index < a.length; index++)
        if (a[index] !== b[index])
          return `${key}: ${String(a[index]).slice(0, 220)} vs ${String(b[index]).slice(0, 220)}`
    } else if (a !== b) {
      return `${key}: ${String(a).slice(0, 220)} vs ${String(b).slice(0, 220)}`
    }
  }
  return "no difference"
}

async function resetStores(ctx: BenchContext, params: WriteParams): Promise<void> {
  if (params.dirty.pg) {
    await restorePostgres(ctx, params.userId, params.saved)
    params.dirty.pg = false
  }
  if (params.dirty.graph) {
    // The production importer replaces the user's graph with what Postgres (now restored) holds.
    await params.world.syncGraph()
    params.dirty.graph = false
  }
}

type Contenders<R> = Partial<Record<ContenderName, (ctx: BenchContext, params: WriteParams) => Promise<R>>>

/**
 * Apply each contender once and check they all leave their store in the same
 * state. A contender that throws is skipped here; the runner reports it as FAILS.
 */
async function checkWriteParity<R>(ctx: BenchContext, params: WriteParams, contenders: Contenders<R>): Promise<void> {
  const before = canonical(await snapshotPostgres(params.world, params.userId))
  const graphBefore = canonical(await snapshotGraph(params.userId))
  if (!sameState(graphBefore, before))
    throw new Error(`scratch import differs: ${firstDifference(graphBefore, before)}`)
  let reference: { name: ContenderName; state: Record<string, unknown> } | undefined
  const names: ContenderName[] = ["app", "sql", "cypher"]
  for (const name of names) {
    const contender = contenders[name]
    if (!contender) continue
    try {
      await contender(ctx, params)
    } catch {
      await resetStores(ctx, params)
      continue
    }
    const state = canonical(
      name === "cypher" ? await snapshotGraph(params.userId) : await snapshotPostgres(params.world, params.userId)
    )
    await resetStores(ctx, params)
    if (sameState(state, before)) throw new Error(`${name} changed nothing`)
    if (!reference) reference = { name, state }
    else if (!sameState(state, reference.state)) {
      throw new Error(
        `${name} leaves its store different from ${reference.name}: ${firstDifference(state, reference.state)}`
      )
    }
  }
}

/** A write scenario on a fresh scratch user: setup builds and checks, reset restores, teardown removes. */
function writeScenario<R>(spec: {
  name: string
  title: string
  notes: string
  contenders: Contenders<R>
  normalize: (result: R) => unknown
}): Scenario<WriteParams, R> {
  // bench/run.ts only resets after a call that returns. A contender that fails after writing
  // (the app delete fails in its storage check after the RPC deleted the boxes) must restore
  // its store itself, or the next contender starts from the changed state.
  const contenders: Contenders<R> = {}
  const names: ContenderName[] = ["app", "sql", "cypher"]
  names.forEach((name) => {
    const contender = spec.contenders[name]
    if (!contender) return
    contenders[name] = async (ctx, params) => {
      try {
        return await contender(ctx, params)
      } catch (error) {
        await resetStores(ctx, params)
        throw error
      }
    }
  })
  return defineScenario<WriteParams, R>({
    name: spec.name,
    title: spec.title,
    notes: spec.notes,
    async setup(ctx) {
      const world = await createParityWorld()
      try {
        const userId = world.owner.id
        const tree = buildScratchTree(userId, ctx.scale)
        await withoutTriggers(ctx, async (client) => {
          // Public roots so the tree can hold public boxes; a cap far above the tree so pastes never hit it.
          await client.query(
            "UPDATE public.user_settings SET root_collection_visibility = 'public', root_wishlist_visibility = 'public', root_share_financials = true WHERE user_id = $1",
            [userId]
          )
          await client.query("UPDATE public.users SET grandfathered_item_count = $2 WHERE id = $1", [
            userId,
            SCRATCH_CAP,
          ])
          await insertJson(client, "public.tags", tree.tags)
          await insertJson(client, "public.boxes", tree.boxes)
          await insertJson(client, "public.items", tree.items)
          await insertJson(client, "public.item_tags", tree.itemTags)
          await insertJson(client, "public.photos", tree.photos)
          await insertJson(client, "public.value_history", tree.values)
        })
        await world.syncGraph()
        const params: WriteParams = {
          world,
          userId,
          client: strictLocalSupabase(userId),
          tree,
          saved: await saveCollection(ctx, userId),
          dirty: { pg: false, graph: false },
        }
        await checkWriteParity(ctx, params, contenders)
        return params
      } catch (error) {
        try {
          await world.cleanup()
        } finally {
          await closeLocalPg()
        }
        throw error
      }
    },
    contenders,
    normalize: spec.normalize,
    reset: resetStores,
    iterations: WRITE_ITERATIONS,
    async teardown(_ctx, params) {
      try {
        await params.world.cleanup()
      } finally {
        await closeLocalPg()
      }
    },
  })
}

/** Audience rank for Cypher: private < friends < public. */
const rank = (expression: string) => `CASE ${expression} WHEN 'private' THEN 0 WHEN 'friends' THEN 1 ELSE 2 END`

const move = writeScenario<number>({
  name: "tree-move",
  title: "Move a whole subtree under a narrower top-level box (clamps every descendant's audience)",
  notes:
    "App path: moveBoxes in lib/api/move-box.ts: ownership select, then validateBoxesMove walks the target's ancestors (one round trip per level), then one UPDATE whose triggers repeat the cycle check and clamp the subtree.",
  contenders: {
    async app(_ctx, params) {
      params.dirty.pg = true
      const { movedCount } = await moveBoxes(
        asAppClient(params.client),
        params.userId,
        [params.tree.sourceId],
        params.tree.narrowId
      )
      return movedCount
    },
    async sql(ctx, params) {
      params.dirty.pg = true
      // guard_box_tree rejects cycles and clamps the moved box; clamp_narrowed_subtrees clamps its descendants.
      const rows = await ctx.sql(
        "UPDATE public.boxes SET parent_box_id = $3 WHERE id = $2 AND user_id = $1 RETURNING id",
        [params.userId, params.tree.sourceId, params.tree.narrowId]
      )
      return rows.length
    },
    async cypher(ctx, params) {
      params.dirty.graph = true
      const rows = await ctx.cypherWrite(
        `${LOCK_AND_BUMP_OWNER}
         MATCH (owner)-[:OWNS]->(box:Box {id: $boxId})
         MATCH (owner)-[:OWNS]->(target:Box {id: $targetId})
         WHERE NOT EXISTS { (target)-[:CHILD_OF]->*(box) }
         OPTIONAL MATCH (box)-[oldParent:CHILD_OF]->(:Box)
         OPTIONAL MATCH (owner)-[oldRoot:ROOT_BOX]->(box)
         DELETE oldParent, oldRoot
         CREATE (box)-[:CHILD_OF]->(target)
         WITH box, target
         SET box.collection_visibility = CASE WHEN ${rank("target.collection_visibility")} < ${rank("box.collection_visibility")} THEN target.collection_visibility ELSE box.collection_visibility END,
             box.wishlist_visibility = CASE WHEN ${rank("target.wishlist_visibility")} < ${rank("box.wishlist_visibility")} THEN target.wishlist_visibility ELSE box.wishlist_visibility END,
             box.updated_at = datetime()
         WITH box
         CALL (box) {
           MATCH (box)<-[:CHILD_OF]-+(descendant:Box)
           WHERE ${rank("descendant.collection_visibility")} > ${rank("box.collection_visibility")}
              OR ${rank("descendant.wishlist_visibility")} > ${rank("box.wishlist_visibility")}
           SET descendant.collection_visibility = CASE WHEN ${rank("descendant.collection_visibility")} > ${rank("box.collection_visibility")} THEN box.collection_visibility ELSE descendant.collection_visibility END,
               descendant.wishlist_visibility = CASE WHEN ${rank("descendant.wishlist_visibility")} > ${rank("box.wishlist_visibility")} THEN box.wishlist_visibility ELSE descendant.wishlist_visibility END,
               descendant.updated_at = datetime()
         }
         RETURN count(box) AS moved`,
        { userId: params.userId, boxId: params.tree.sourceId, targetId: params.tree.narrowId }
      )
      if (rows.length === 0 || Number(rows[0].moved) !== 1) throw new Error("move rejected")
      return Number(rows[0].moved)
    },
  },
  normalize: (moved) => moved,
})

const remove = writeScenario<number>({
  name: "tree-delete-subtree",
  title: "Delete a whole subtree with its items (delete-all); wishlist items aimed at it are detached",
  notes:
    "Postgres cost today: the wishlist_target_box_id foreign key (ON DELETE SET NULL) has only a partial index (WHERE is_wishlist), so each deleted box's FK action seq-scans all of items (~190k rows locally). App path: deleteBoxes in lib/api/delete-box.ts: the sharing_delete_boxes RPC through PostgREST (service role), then removeUnreferencedUnregisteredStorage's .in(storage_path) select over the deleted photos (Storage itself is stubbed locally). The app swallows a failed select; here it fails the contender.",
  contenders: {
    async app(_ctx, params) {
      params.dirty.pg = true
      const { data, error } = await params.world.service.rpc("sharing_delete_boxes", {
        p_actor_id: params.userId,
        p_box_ids: [params.tree.sourceId],
        p_mode: "delete-all",
      })
      if (error) throw error
      const envelope = data as {
        ok: boolean
        data?: { deletedCount: number; photos: { id: string; storage_path: string | null; asset_id: string | null }[] }
      }
      if (!envelope.ok || !envelope.data) throw new Error(`sharing_delete_boxes failed: ${JSON.stringify(envelope)}`)
      // removeUnreferencedUnregisteredStorage: which deleted photos' blobs no other photo row still uses.
      // The app logs a failed select and carries on (the blobs then leak); here a failed select fails the
      // contender, so a request that cannot work at this size is reported instead of timed.
      const paths = envelope.data.photos
        .filter((photo) => !photo.asset_id && photo.storage_path)
        .map((photo) => photo.storage_path as string)
      if (paths.length > 0) {
        const { error: referenceError } = await params.client
          .from("photos")
          .select("id, storage_path, items!inner(user_id)")
          .in("storage_path", paths)
          .eq("items.user_id", params.userId)
        if (referenceError) throw referenceError
      }
      return envelope.data.deletedCount
    },
    async sql(ctx, params) {
      params.dirty.pg = true
      // Cascades remove the subtree and its items; preserve_deleted_box_wishlist detaches wishlist items first.
      const rows = await ctx.sql("DELETE FROM public.boxes WHERE id = $2 AND user_id = $1 RETURNING id", [
        params.userId,
        params.tree.sourceId,
      ])
      return rows.length
    },
    async cypher(ctx, params) {
      params.dirty.graph = true
      const rows = await ctx.cypherWrite(
        `${LOCK_AND_BUMP_OWNER}
         MATCH (owner)-[:OWNS]->(top:Box {id: $boxId})
         CALL (top) {
           MATCH (top)<-[:CHILD_OF]-*(box:Box)<-[target:WISHLIST_FOR]-(wish:Item)
           SET wish.wishlist_detached_visibility = box.wishlist_visibility, wish.updated_at = datetime()
           DELETE target
         }
         CALL (top) {
           MATCH (top)<-[:CHILD_OF]-*(:Box)<-[:IN_BOX]-(item:Item)
           OPTIONAL MATCH (item)-[:HAS_PHOTO|HAS_VALUE]->(child)
           DETACH DELETE child, item
         }
         CALL (top) {
           MATCH (top)<-[:CHILD_OF]-*(box:Box)
           DETACH DELETE box
         }
         RETURN 1 AS deleted`,
        { userId: params.userId, boxId: params.tree.sourceId }
      )
      if (rows.length === 0) throw new Error("box not found")
      return Number(rows[0].deleted)
    },
  },
  normalize: (deleted) => deleted,
})

/** Trimmed text, or null when empty: what the paste payload does with names and descriptions. */
const trimmedOrNull = (expression: string) =>
  `CASE WHEN trim(coalesce(${expression}, '')) = '' THEN null ELSE trim(${expression}) END`

const paste = writeScenario<number>({
  name: "tree-paste",
  title: "Paste (duplicate) a whole subtree with its items, photos, tags and value history under another box",
  notes:
    "App path: app/api/boxes/paste/route.ts: target ownership select, expandBoxRefsToTrees (the per-level subtree walk, then boxes, items, wishlist items and value history each with .in(ids)), subscription and cap selects, then the paste_box_trees_atomic RPC.",
  contenders: {
    async app(_ctx, params) {
      params.dirty.pg = true
      const supabase = asAppClient(params.client)
      const target = params.tree.otherId
      const owned = await getOwnedBoxIdSet(supabase, params.userId, [target])
      if (!owned.has(target)) throw new Error("target not owned")
      const trees = await expandBoxRefsToTrees(supabase, params.userId, [params.tree.sourceId])
      const { isPro } = await getSubscriptionStatus(supabase, params.userId)
      const cap = await getEffectiveCap(supabase, params.userId, isPro)
      const { nodes, items, wishlistItems } = flattenBoxCopyTreesForAtomicPaste(trees)
      const { data, error } = await params.client.rpc("paste_box_trees_atomic", {
        p_user_id: params.userId,
        p_target_parent_box_id: target,
        p_cap: Number.isFinite(cap) ? cap : null,
        p_nodes: nodes,
        p_items: items,
        p_wishlist_items: wishlistItems,
      })
      if (error) throw error
      return ((data as { created_box_ids?: string[] }).created_box_ids ?? []).length
    },
    async sql(ctx, params) {
      params.dirty.pg = true
      // The payload the app builds in TypeScript, built in SQL and handed to the same function in one statement.
      const rows = await ctx.sql<{ result: { created_box_ids: string[] } }>(
        `WITH RECURSIVE tree AS (
           SELECT b.id, b.parent_box_id FROM public.boxes b WHERE b.id = $2 AND b.user_id = $1
           UNION ALL
           SELECT child.id, child.parent_box_id FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         ),
         ordered_boxes AS (
           SELECT b.*, row_number() OVER (PARTITION BY b.parent_box_id ORDER BY b.position, b.id) - 1 AS pos
           FROM public.boxes b JOIN tree ON tree.id = b.id
         ),
         nodes AS (
           SELECT jsonb_agg(jsonb_build_object(
             'temp_id', id,
             'parent_temp_id', CASE WHEN id = $2 THEN NULL ELSE parent_box_id END,
             'name', btrim(name),
             'description', nullif(btrim(coalesce(description, '')), ''),
             'position', CASE WHEN id = $2 THEN 0 ELSE pos END)) AS payload
           FROM ordered_boxes
         ),
         source_items AS (
           SELECT i.*, row_number() OVER (PARTITION BY i.is_wishlist, coalesce(i.box_id, i.wishlist_target_box_id) ORDER BY i.position, i.id) - 1 AS pos
           FROM public.items i
           WHERE i.user_id = $1
             AND ((NOT i.is_wishlist AND i.box_id IN (SELECT id FROM tree))
               OR (i.is_wishlist AND i.wishlist_target_box_id IN (SELECT id FROM tree)))
         ),
         item_payloads AS (
           SELECT si.is_wishlist, jsonb_build_object(
             'box_temp_id', coalesce(si.box_id, si.wishlist_target_box_id),
             'position', si.pos,
             'name', btrim(si.name),
             'description', nullif(btrim(coalesce(si.description, '')), ''),
             'current_value', si.current_value,
             'acquisition_date', si.acquisition_date,
             'acquisition_price', si.acquisition_price,
             'expected_price', si.expected_price,
             'thumbnail_url', coalesce((SELECT p.url FROM public.photos p WHERE p.item_id = si.id AND p.is_thumbnail LIMIT 1), si.thumbnail_url),
             'photos', coalesce((SELECT jsonb_agg(jsonb_build_object('url', p.url, 'storage_path', p.storage_path, 'is_thumbnail', p.is_thumbnail))
                                 FROM public.photos p WHERE p.item_id = si.id), '[]'::jsonb),
             'tag_ids', coalesce((SELECT jsonb_agg(it.tag_id) FROM public.item_tags it WHERE it.item_id = si.id), '[]'::jsonb),
             'value_history', coalesce((SELECT jsonb_agg(jsonb_build_object('value', v.value, 'recorded_at', v.recorded_at) ORDER BY v.recorded_at)
                                        FROM public.value_history v WHERE v.item_id = si.id), '[]'::jsonb)) AS payload
           FROM source_items si
         )
         SELECT public.paste_box_trees_atomic(
           $1, $3, NULL,
           (SELECT payload FROM nodes),
           coalesce((SELECT jsonb_agg(payload) FROM item_payloads WHERE NOT is_wishlist), '[]'::jsonb),
           coalesce((SELECT jsonb_agg(payload) FROM item_payloads WHERE is_wishlist), '[]'::jsonb)) AS result`,
        [params.userId, params.tree.sourceId, params.tree.otherId]
      )
      return (rows[0].result.created_box_ids ?? []).length
    },
    async cypher(ctx, params) {
      params.dirty.graph = true
      // COPY_OF links each copy to its source while the statement runs, so parents and items find
      // their copies by relationship instead of a lookup; the statement removes them before it ends.
      const rows = await ctx.cypherWrite(
        `${LOCK_AND_BUMP_OWNER}
         MATCH (owner)-[:OWNS]->(source:Box {id: $sourceId})
         MATCH (owner)-[:OWNS]->(target:Box {id: $targetId})
         WHERE NOT EXISTS { (target)-[:CHILD_OF]->*(source) }
         WITH owner, source, target,
              COUNT { (source)<-[:CHILD_OF]-*(:Box)<-[:IN_BOX]-(:Item) } AS incoming,
              COUNT { (owner)-[:OWNS]->(owned:Item) WHERE NOT owned.is_wishlist } AS current
         WHERE $cap IS NULL OR incoming = 0 OR current + incoming <= $cap
         CALL (owner, source, target) {
           MATCH (source)<-[:CHILD_OF]-*(src:Box)
           OPTIONAL MATCH (src)-[:CHILD_OF]->(srcParent:Box)
           WITH owner, source, target, src,
                CASE WHEN src = source THEN 0
                     ELSE COUNT { (srcParent)<-[:CHILD_OF]-(sibling:Box)
                                  WHERE sibling.position < src.position OR (sibling.position = src.position AND sibling.id < src.id) } END AS position
           CREATE (copy:Box {id: randomUUID(), user_id: owner.id, name: trim(src.name), position: position,
                             collection_visibility: target.collection_visibility, wishlist_visibility: target.wishlist_visibility,
                             share_financials: target.share_financials, created_at: datetime(), updated_at: datetime()})
           SET copy.description = ${trimmedOrNull("src.description")}
           CREATE (owner)-[:OWNS]->(copy)-[:COPY_OF]->(src)
         }
         CALL (source, target) {
           MATCH (source)<-[:CHILD_OF]-*(src:Box)<-[:COPY_OF]-(copy:Box)
           OPTIONAL MATCH (src)-[:CHILD_OF]->(:Box)<-[:COPY_OF]-(parentCopy:Box)
           WITH copy, CASE WHEN src = source THEN target ELSE parentCopy END AS parent
           CREATE (copy)-[:CHILD_OF]->(parent)
         }
         CALL (owner, source) {
           MATCH (source)<-[:CHILD_OF]-*(src:Box)<-[:COPY_OF]-(copy:Box)
           MATCH (src)<-[link:IN_BOX|WISHLIST_FOR]-(item:Item)
           WITH owner, copy, item, type(link) AS kind,
                COUNT { (src)<-[sibling:IN_BOX|WISHLIST_FOR]-(other:Item)
                        WHERE type(sibling) = type(link)
                          AND (other.position < item.position OR (other.position = item.position AND other.id < item.id)) } AS position,
                COLLECT { MATCH (item)-[:HAS_PHOTO]->(photo:Photo) WHERE photo.is_thumbnail RETURN photo.url LIMIT 1 } AS thumbnails
           WITH owner, copy, item, kind, position, coalesce(head(thumbnails), item.thumbnail_url) AS thumbnail
           CREATE (copied:Item {id: randomUUID(), user_id: owner.id, name: trim(item.name), is_wishlist: kind = 'WISHLIST_FOR',
                                position: position, created_at: datetime(), updated_at: datetime()})
           SET copied.description = ${trimmedOrNull("item.description")},
               copied.thumbnail_url = CASE WHEN thumbnail = '' THEN null ELSE thumbnail END,
               copied.current_value = item.current_value,
               copied.acquisition_date = CASE WHEN kind = 'IN_BOX' THEN item.acquisition_date END,
               copied.acquisition_price = CASE WHEN kind = 'IN_BOX' THEN item.acquisition_price END,
               copied.expected_price = CASE WHEN kind = 'WISHLIST_FOR' THEN item.expected_price END
           CREATE (owner)-[:OWNS]->(copied)
           FOREACH (_ IN CASE WHEN kind = 'IN_BOX' THEN [1] ELSE [] END | CREATE (copied)-[:IN_BOX]->(copy))
           FOREACH (_ IN CASE WHEN kind = 'WISHLIST_FOR' THEN [1] ELSE [] END | CREATE (copied)-[:WISHLIST_FOR]->(copy))
           WITH item, copied
           CALL (item, copied) {
             MATCH (item)-[:TAGGED]->(tag:Tag)
             CREATE (copied)-[:TAGGED]->(tag)
           }
           CALL (item, copied) {
             MATCH (item)-[:HAS_PHOTO]->(photo:Photo)
             CREATE (copied)-[:HAS_PHOTO]->(:Photo {id: randomUUID(), url: photo.url, storage_path: photo.storage_path,
                                                    is_thumbnail: photo.is_thumbnail, uploaded_at: datetime()})
           }
           CALL (item, copied) {
             MATCH (item)-[:HAS_VALUE]->(point:ValuePoint)
             CREATE (copied)-[:HAS_VALUE]->(:ValuePoint {id: randomUUID(), value: point.value, recorded_at: point.recorded_at})
           }
         }
         WITH source, COLLECT { MATCH (target)<-[:CHILD_OF]-(rootCopy:Box)-[:COPY_OF]->(source) RETURN rootCopy.id } AS created
         CALL (source) {
           MATCH (source)<-[:CHILD_OF]-*(:Box)<-[copyOf:COPY_OF]-(:Box)
           DELETE copyOf
         }
         RETURN size(created) AS created`,
        { userId: params.userId, sourceId: params.tree.sourceId, targetId: params.tree.otherId, cap: SCRATCH_CAP }
      )
      if (rows.length === 0) throw new Error("paste rejected (missing box, cycle or item cap)")
      // Like created_box_ids from paste_box_trees_atomic: the new top box of each pasted tree.
      return Number(rows[0].created)
    },
  },
  normalize: (created) => created,
})

const treeWrites = [move, remove, paste]
export default treeWrites
