import { defineScenario, type BenchContext, type Scenario } from "../lib/scenario"
import { callEnvelope, NICKNAME_CYPHER, NICKNAME_SQL, PUBLISHABLE_CYPHER } from "./social-graph"

/**
 * Read-only scenarios for audience-based visibility of the focus user's
 * collection: what `sharing_read_context` decides about a viewer, which boxes
 * and items a friend or a guest sees, and the connected-visible-tree walk the
 * public stats use. A box is visible when its own `collection_visibility`
 * admits the viewer (`public` for everyone, `friends` for friends; `private`
 * for nobody, not even the owner on a public page) and the owner is
 * publishable and not blocked either way.
 */

type ViewerKind = "guest" | "owner" | "friend" | "stranger" | "pending" | "blocked" | "blocker"

function viewerFor(ctx: BenchContext, kind: ViewerKind): string | null {
  switch (kind) {
    case "guest":
      return null
    case "owner":
      return ctx.focusUserId
    case "friend":
      return ctx.friendUserIds[0]
    case "pending":
      return ctx.strangerUserIds[0]
    case "blocked":
      return ctx.strangerUserIds[3]
    case "blocker":
      return ctx.strangerUserIds[4]
    default:
      return ctx.strangerUserIds[5]
  }
}

/**
 * SQL: one row with `ok` (owner publishable, no block either way) and `fr`
 * (viewer may see `friends` audiences: the owner or an accepted friend).
 * Always used as a MATERIALIZED CTE: the sharing_private helpers carry
 * `SET search_path` and cannot be inlined, so an inlined CTE lets the planner
 * push `pair_is_friends` into the per-box filter (~4k calls, 150 ms at scale l).
 */
const ACCESS_SQL = `
  SELECT sharing_private.owner_is_publishable($1) AND NOT sharing_private.pair_is_blocked($2, $1) AS ok,
         ($2::uuid IS NOT NULL AND ($2 = $1 OR sharing_private.pair_is_friends($2, $1))) AS fr`

/** SQL predicate: box `alias` is visible given `access`. */
const VISIBLE_SQL = (alias: string) =>
  `(${alias}.collection_visibility = 'public' OR (${alias}.collection_visibility = 'friends' AND access.fr))`

/**
 * Cypher prefix: binds `owner` (only if publishable and not blocked with the
 * viewer) and `isFriend`. Needs `$ownerId` and `$viewerId` (null for a guest).
 * A viewer id with no User node is a stranger, as in SQL: no block, no friendship.
 */
const ACCESS_CYPHER = `
  MATCH (owner:User {id: $ownerId}) WHERE ${PUBLISHABLE_CYPHER("owner")}
  OPTIONAL MATCH (viewer:User {id: $viewerId})
  WITH owner, viewer
  WHERE viewer IS NULL OR NOT EXISTS { (viewer)-[:BLOCKS]-(owner) }
  WITH owner, (viewer IS NOT NULL AND (viewer = owner OR EXISTS { (viewer)-[:FRIENDS_WITH]-(owner) })) AS isFriend`

const VISIBLE_CYPHER = (alias: string) =>
  `(${alias}.collection_visibility = 'public' OR (${alias}.collection_visibility = 'friends' AND isFriend))`

/** The app's two calls for any page: context (for revision and category), then the page. */
async function appPage(ctx: BenchContext, viewerId: string | null, surface: string, parentId: string | null) {
  const context = await callEnvelope(ctx.service, "sharing_read_context", {
    p_owner_id: ctx.focusUserId,
    p_viewer_id: viewerId,
  })
  return callEnvelope(ctx.service, "sharing_read_page", {
    p_owner_id: ctx.focusUserId,
    p_viewer_id: viewerId,
    p_surface: surface,
    p_parent_id: parentId,
    p_after_key: null,
    p_expected_revision: context.revision,
  })
}

// ---------------------------------------------------------------- viewer category

interface ContextAnswer {
  category: string
  relationship: string
  nickname: string
  bio: string
  revision: string
}

const NOT_FOUND: ContextAnswer = { category: "not_found", relationship: "", nickname: "", bio: "", revision: "" }

function viewerCategory(kind: ViewerKind, expected: string): Scenario<{ viewerId: string | null }, ContextAnswer> {
  return defineScenario<{ viewerId: string | null }, ContextAnswer>({
    name: `visibility-viewer-${kind}`,
    title: `Viewer category for a profile visit: ${kind} viewer (expect ${expected})`,
    notes:
      "App path: lib/sharing/server/read-core.ts context() calls sharing_read_context through PostgREST as service_role. " +
      "It checks the owner is publishable and no block exists either way (else not_found), then classifies the viewer " +
      "(guest/owner/friend/stranger) and the relationship (self/friends/outgoing_pending/incoming_pending/none), and returns " +
      "the profile. Compared on category, relationship, nickname and bio; the revision is fetched but not compared.",
    async setup(ctx) {
      return { viewerId: viewerFor(ctx, kind) }
    },
    contenders: {
      async app(ctx, { viewerId }) {
        const { data, error } = await ctx.service.rpc("sharing_read_context", {
          p_owner_id: ctx.focusUserId,
          p_viewer_id: viewerId,
        })
        if (error) throw new Error(error.message)
        const envelope = data as {
          ok: boolean
          error?: { code: string }
          data?: {
            revision: string
            viewerCategory: string
            profile: { nickname: string; bio: string; relationship: string }
          }
        }
        if (!envelope.ok) {
          if (envelope.error?.code === "not_found") return NOT_FOUND
          throw new Error(envelope.error?.code ?? "sharing_read_context failed")
        }
        const result = envelope.data!
        return {
          category: result.viewerCategory,
          relationship: result.profile.relationship,
          nickname: result.profile.nickname,
          bio: result.profile.bio,
          revision: result.revision,
        }
      },
      async sql(ctx, { viewerId }) {
        const rows = await ctx.sql<ContextAnswer & { ok: boolean }>(
          `SELECT (sharing_private.owner_is_publishable($1) AND NOT sharing_private.pair_is_blocked($2, $1)) AS ok,
             CASE WHEN $2::uuid IS NULL THEN 'guest' WHEN $2 = $1 THEN 'owner'
                  WHEN f.status = 'accepted' THEN 'friend' ELSE 'stranger' END AS category,
             CASE WHEN $2::uuid IS NULL THEN 'none' WHEN $2 = $1 THEN 'self'
                  WHEN f.status = 'accepted' THEN 'friends'
                  WHEN f.status = 'pending' THEN CASE WHEN f.requested_by = $2 THEN 'outgoing_pending' ELSE 'incoming_pending' END
                  ELSE 'none' END AS relationship,
             ${NICKNAME_SQL("u", "u.id")} AS nickname,
             coalesce(p.bio, '') AS bio,
             u.sharing_revision::text AS revision
           FROM public.users u
           LEFT JOIN public.public_profiles p ON p.user_id = u.id
           LEFT JOIN public.social_friendships f ON $2::uuid IS NOT NULL AND $2 <> $1
             AND f.user_low = least($1, $2::uuid) AND f.user_high = greatest($1, $2::uuid)
           WHERE u.id = $1`,
          [ctx.focusUserId, viewerId]
        )
        if (rows.length === 0 || !rows[0].ok) return NOT_FOUND
        const row = rows[0]
        return {
          category: row.category,
          relationship: row.relationship,
          nickname: row.nickname,
          bio: row.bio,
          revision: row.revision,
        }
      },
      async cypher(ctx, { viewerId }) {
        const rows = await ctx.cypher(
          `MATCH (owner:User {id: $ownerId}) WHERE ${PUBLISHABLE_CYPHER("owner")}
           OPTIONAL MATCH (viewer:User {id: $viewerId})
           WITH owner, viewer
           WHERE viewer IS NULL OR NOT EXISTS { (viewer)-[:BLOCKS]-(owner) }
           OPTIONAL MATCH (owner)-[friendship:FRIENDS_WITH]-(viewer)
           OPTIONAL MATCH (viewer)-[outgoing:REQUESTED]->(owner)
           OPTIONAL MATCH (owner)-[incoming:REQUESTED]->(viewer)
           RETURN
             CASE WHEN $viewerId IS NULL THEN 'guest' WHEN $viewerId = owner.id THEN 'owner'
                  WHEN friendship IS NOT NULL THEN 'friend' ELSE 'stranger' END AS category,
             CASE WHEN $viewerId IS NULL THEN 'none' WHEN $viewerId = owner.id THEN 'self'
                  WHEN friendship IS NOT NULL THEN 'friends'
                  WHEN outgoing IS NOT NULL THEN 'outgoing_pending'
                  WHEN incoming IS NOT NULL THEN 'incoming_pending' ELSE 'none' END AS relationship,
             ${NICKNAME_CYPHER("owner")} AS nickname,
             coalesce(owner.bio, '') AS bio,
             toString(coalesce(owner.sharing_revision, 0)) AS revision`,
          { ownerId: ctx.focusUserId, viewerId }
        )
        if (rows.length === 0) return NOT_FOUND
        const row = rows[0]
        return {
          category: row.category as string,
          relationship: row.relationship as string,
          nickname: row.nickname as string,
          bio: row.bio as string,
          revision: row.revision as string,
        }
      },
    },
    normalize: (answer) => {
      if (answer.category !== expected) throw new Error(`expected category ${expected}, got ${answer.category}`)
      return {
        category: answer.category,
        relationship: answer.relationship,
        nickname: answer.nickname,
        bio: answer.bio,
      }
    },
  })
}

const viewerCategories = [
  viewerCategory("guest", "guest"),
  viewerCategory("owner", "owner"),
  viewerCategory("friend", "friend"),
  viewerCategory("pending", "stranger"),
  viewerCategory("blocked", "not_found"),
]

// ---------------------------------------------------------------- top-level boxes

interface BoxRow {
  id: string
  hasVisibleChildren: boolean
}

function topLevelBoxes(kind: "friend" | "guest"): Scenario<{ viewerId: string | null }, BoxRow[]> {
  return defineScenario<{ viewerId: string | null }, BoxRow[]>({
    name: `visibility-top-boxes-${kind}`,
    title: `Visible top-level boxes of the focus user, first page, for a ${kind} viewer`,
    notes:
      "App path: read-core.ts page() calls sharing_read_context, then sharing_read_page (surface boxes, no parent) with the " +
      "revision, both through PostgREST as service_role; both calls are timed. The function checks every box and every child " +
      "with collection_box_is_visible, which re-runs the publishable and block checks per row. Compared on box ids in " +
      "(position, id) order and the hasVisibleChildren flag.",
    async setup(ctx) {
      return { viewerId: viewerFor(ctx, kind) }
    },
    contenders: {
      async app(ctx, { viewerId }) {
        const page = await appPage(ctx, viewerId, "boxes", null)
        const rows = page.rows as { item: { id: string; hasVisibleChildren: boolean } }[]
        return rows.map((row) => ({ id: row.item.id, hasVisibleChildren: row.item.hasVisibleChildren }))
      },
      async sql(ctx, { viewerId }) {
        return ctx.sql<BoxRow>(
          `WITH access AS MATERIALIZED (${ACCESS_SQL})
           SELECT b.id, EXISTS (SELECT 1 FROM public.boxes c WHERE c.user_id = $1 AND c.parent_box_id = b.id AND ${VISIBLE_SQL("c")}) AS "hasVisibleChildren"
           FROM access, public.boxes b
           WHERE access.ok AND b.user_id = $1 AND b.parent_box_id IS NULL AND ${VISIBLE_SQL("b")}
           ORDER BY coalesce(b.position, 0), b.id
           LIMIT 21`,
          [ctx.focusUserId, viewerId]
        )
      },
      async cypher(ctx, { viewerId }) {
        const rows = await ctx.cypher(
          `${ACCESS_CYPHER}
           MATCH (owner)-[:ROOT_BOX]->(b:Box)
           WHERE ${VISIBLE_CYPHER("b")}
           RETURN b.id AS id, EXISTS { MATCH (b)<-[:CHILD_OF]-(c:Box) WHERE ${VISIBLE_CYPHER("c")} } AS hasVisibleChildren
           ORDER BY coalesce(b.position, 0), b.id
           LIMIT 21`,
          { ownerId: ctx.focusUserId, viewerId }
        )
        return rows.map((row) => ({ id: row.id as string, hasVisibleChildren: row.hasVisibleChildren as boolean }))
      },
    },
    normalize: (rows) => rows.map((row) => [row.id, row.hasVisibleChildren]),
  })
}

// ---------------------------------------------------------------- connected visible tree

function connectedBoxes(kind: "friend" | "guest"): Scenario<{ viewerId: string | null }, string[]> {
  return defineScenario<{ viewerId: string | null }, string[]>({
    name: `visibility-connected-boxes-${kind}`,
    title: `Every box reachable from the root through visible boxes only, for a ${kind} viewer`,
    notes:
      "App path: sharing_private.visible_connected_box_ids, which sharing_read_stats runs internally (its 8000-box cap and " +
      "item filter). sharing_private is not exposed through PostgREST, so `app` here is that same function called directly " +
      "over SQL, not a PostgREST round trip. It checks collection_box_is_visible (publishable + block + friendship lookups) " +
      "on every box it visits. sql: the same recursive walk with the viewer's access resolved once. cypher: a quantified " +
      "path whose every step must be visible, so the walk stops at a hidden box. Compared on the sorted id set.",
    async setup(ctx) {
      return { viewerId: viewerFor(ctx, kind) }
    },
    contenders: {
      async app(ctx, { viewerId }) {
        const rows = await ctx.sql<{ id: string }>(
          "SELECT id FROM sharing_private.visible_connected_box_ids($1, $2, NULL) AS id ORDER BY id",
          [ctx.focusUserId, viewerId]
        )
        return rows.map((row) => row.id)
      },
      async sql(ctx, { viewerId }) {
        const rows = await ctx.sql<{ id: string }>(
          `WITH RECURSIVE access AS MATERIALIZED (${ACCESS_SQL}),
           tree AS (
             SELECT b.id FROM access, public.boxes b
             WHERE access.ok AND b.user_id = $1 AND b.parent_box_id IS NULL AND ${VISIBLE_SQL("b")}
             UNION ALL
             SELECT c.id FROM tree t
             JOIN public.boxes c ON c.parent_box_id = t.id AND c.user_id = $1
             CROSS JOIN access
             WHERE ${VISIBLE_SQL("c")}
           )
           SELECT id FROM tree ORDER BY id`,
          [ctx.focusUserId, viewerId]
        )
        return rows.map((row) => row.id)
      },
      async cypher(ctx, { viewerId }) {
        const rows = await ctx.cypher(
          `${ACCESS_CYPHER}
           MATCH (owner)-[:ROOT_BOX]->(root:Box)
           WHERE ${VISIBLE_CYPHER("root")}
           MATCH (root)(()<-[:CHILD_OF]-(c:Box) WHERE ${VISIBLE_CYPHER("c")})*(b:Box)
           RETURN DISTINCT b.id AS id ORDER BY id`,
          { ownerId: ctx.focusUserId, viewerId }
        )
        return rows.map((row) => row.id as string)
      },
    },
    normalize: (ids) => ({ count: ids.length, ids: ids.slice().sort() }),
  })
}

// ---------------------------------------------------------------- items in one box

interface ItemRow {
  id: string
  thumbnailReferenceId: string | null
  currentValue: number | null
  acquisitionPrice: number | null
  acquisitionDate: string | null
}

function boxItems(shareFinancials: boolean): Scenario<{ boxId: string; viewerId: string }, ItemRow[]> {
  const label = shareFinancials ? "financials-shown" : "financials-masked"
  return defineScenario<{ boxId: string; viewerId: string }, ItemRow[]>({
    name: `visibility-box-items-${label}`,
    title: `Visible items in one box for a friend viewer, first page, share_financials = ${shareFinancials}`,
    notes:
      "App path: read-core.ts page() calls sharing_read_context, then sharing_read_page (surface items, parent = the box) " +
      "through PostgREST; both calls are timed (thumbnail URL signing afterwards is not). The function checks the box is " +
      "visible, then returns up to 21 items by (position, id) with current value, acquisition price and date nulled when " +
      "the box does not share financials. The box is the friend-visible one with the most items and the given flag. " +
      "Compared on item ids, thumbnail photo id and the (masked) financial fields.",
    async setup(ctx) {
      const viewerId = ctx.friendUserIds[0]
      const rows = await ctx.sql<{ id: string }>(
        `SELECT b.id FROM public.boxes b JOIN public.items i ON i.box_id = b.id AND NOT i.is_wishlist
         WHERE b.user_id = $1 AND b.share_financials = $2 AND sharing_private.collection_box_is_visible(b.id, $3)
         GROUP BY b.id ORDER BY count(*) DESC, b.id LIMIT 1`,
        [ctx.focusUserId, shareFinancials, viewerId]
      )
      if (rows.length === 0) throw new Error(`no friend-visible box with share_financials = ${shareFinancials}`)
      return { boxId: rows[0].id, viewerId }
    },
    contenders: {
      async app(ctx, { boxId, viewerId }) {
        const page = await appPage(ctx, viewerId, "items", boxId)
        const rows = page.rows as { item: ItemRow }[]
        return rows.map((row) => ({
          id: row.item.id,
          thumbnailReferenceId: row.item.thumbnailReferenceId,
          currentValue: row.item.currentValue,
          acquisitionPrice: row.item.acquisitionPrice,
          acquisitionDate: row.item.acquisitionDate,
        }))
      },
      async sql(ctx, { boxId, viewerId }) {
        return ctx.sql<ItemRow>(
          `WITH access AS MATERIALIZED (${ACCESS_SQL})
           SELECT i.id,
             (SELECT p.id FROM public.photos p WHERE p.item_id = i.id ORDER BY p.is_thumbnail DESC, p.uploaded_at, p.id LIMIT 1) AS "thumbnailReferenceId",
             CASE WHEN b.share_financials THEN i.current_value END::float8 AS "currentValue",
             CASE WHEN b.share_financials THEN i.acquisition_price END::float8 AS "acquisitionPrice",
             CASE WHEN b.share_financials THEN i.acquisition_date::text END AS "acquisitionDate"
           FROM access
           JOIN public.boxes b ON b.id = $3 AND b.user_id = $1 AND ${VISIBLE_SQL("b")}
           JOIN public.items i ON i.box_id = b.id AND i.user_id = $1 AND NOT i.is_wishlist
           WHERE access.ok
           ORDER BY coalesce(i.position, 0), i.id
           LIMIT 21`,
          [ctx.focusUserId, viewerId, boxId]
        )
      },
      async cypher(ctx, { boxId, viewerId }) {
        const rows = await ctx.cypher(
          `${ACCESS_CYPHER}
           MATCH (b:Box {id: $boxId}) WHERE b.user_id = owner.id AND ${VISIBLE_CYPHER("b")}
           MATCH (i:Item)-[:IN_BOX]->(b) WHERE coalesce(i.is_wishlist, false) = false
           WITH b, i ORDER BY coalesce(i.position, 0), i.id LIMIT 21
           RETURN i.id AS id,
             COLLECT { MATCH (i)-[:HAS_PHOTO]->(p:Photo) RETURN p.id ORDER BY p.is_thumbnail DESC, p.uploaded_at, p.id LIMIT 1 }[0] AS thumbnailReferenceId,
             CASE WHEN b.share_financials THEN i.current_value END AS currentValue,
             CASE WHEN b.share_financials THEN i.acquisition_price END AS acquisitionPrice,
             CASE WHEN b.share_financials THEN toString(i.acquisition_date) END AS acquisitionDate
           ORDER BY coalesce(i.position, 0), i.id`,
          { ownerId: ctx.focusUserId, viewerId, boxId }
        )
        return rows.map((row) => ({
          id: row.id as string,
          thumbnailReferenceId: (row.thumbnailReferenceId as string | null) ?? null,
          currentValue: row.currentValue as number | null,
          acquisitionPrice: row.acquisitionPrice as number | null,
          acquisitionDate: row.acquisitionDate as string | null,
        }))
      },
    },
    normalize: (rows) => {
      const money = (value: unknown) =>
        value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100
      const masked = rows.every(
        (row) => row.currentValue === null && row.acquisitionPrice === null && row.acquisitionDate === null
      )
      if (rows.length === 0) throw new Error("the chosen box returned no items")
      if (masked !== !shareFinancials)
        throw new Error(`financial fields ${masked ? "masked" : "shown"} but share_financials = ${shareFinancials}`)
      return rows.map((row) => [
        row.id,
        row.thumbnailReferenceId ?? null,
        money(row.currentValue),
        money(row.acquisitionPrice),
        row.acquisitionDate === null || row.acquisitionDate === undefined
          ? null
          : String(row.acquisitionDate).slice(0, 10),
      ])
    },
  })
}

const scenarios = [
  ...viewerCategories,
  topLevelBoxes("friend"),
  topLevelBoxes("guest"),
  connectedBoxes("friend"),
  connectedBoxes("guest"),
  boxItems(false),
  boxItems(true),
] as unknown as Scenario<never, unknown>[]

export default scenarios
