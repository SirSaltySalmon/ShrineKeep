import { ITEM_WITH_EMBEDS_PLAIN_RETURN, mapItem, mapItemWithEmbedsPlain } from "@/lib/graph/mappers"
import { readRows, type GraphRow } from "@/lib/graph/tx"
import type {
  CollectionContextRow,
  ContextTagLink,
  WishlistContextRow,
  WishlistData,
  WishlistItemRow,
} from "./types"
import { isUuid } from "./types"

/*
 * Every statement starts from `(:User {id: $userId})` and checks `user_id` on
 * every node it reaches (items, boxes on the way down a subtree, tags): there
 * is no RLS behind these queries. Each read is one auto-committed statement.
 */

/** The wishlist page: every wishlist item with photos and tags, newest first (id breaks ties). */
const WISHLIST_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(i:Item {user_id: $userId})
  WHERE i.is_wishlist = true
  ${ITEM_WITH_EMBEDS_PLAIN_RETURN}
  ORDER BY i.created_at DESC, i.id DESC`

/** `item_tags(tag:tags(id, name))` for the item bound to `i`, as an expression. */
const CONTEXT_TAGS = `COLLECT { MATCH (i)-[:TAGGED]->(t:Tag {user_id: $userId}) RETURN t {.id, .name} AS t ORDER BY t.name, t.id }`

const RESOLVE_COLLECTION_ITEMS = `
  MATCH (:User {id: $userId})-[:OWNS]->(i:Item {user_id: $userId})
  WHERE i.id IN $ids AND i.is_wishlist = false
  RETURN i, ${CONTEXT_TAGS} AS tags`

/**
 * The item-matching part of a collection-context page, with the user bound to `u`.
 * Three fixed shapes; the request only chooses which one runs.
 */
const COLLECTION_SCOPES = {
  /** Owned items in no box (`box_id IS NULL`). */
  root: `MATCH (u)-[:ROOT_ITEM]->(i:Item {user_id: $userId}) WHERE i.is_wishlist = false`,
  /** Every owned item. */
  all: `MATCH (u)-[:OWNS]->(i:Item {user_id: $userId}) WHERE i.is_wishlist = false`,
  /** Items in one box. */
  box: `MATCH (u)-[:OWNS]->(:Box {id: $boxId, user_id: $userId})<-[:IN_BOX]-(i:Item {user_id: $userId})
        WHERE i.is_wishlist = false`,
  /** Items in a box or anywhere below it: one traversal, every box on the way must be the user's. */
  subtree: `MATCH (u)-[:OWNS]->(top:Box {id: $boxId, user_id: $userId})
              ((parent:Box)<-[:CHILD_OF]-(child:Box WHERE child.user_id = $userId))*
              (b:Box)
            MATCH (b)<-[:IN_BOX]-(i:Item {user_id: $userId})
            WHERE i.is_wishlist = false`,
} as const

function collectionPage(scope: string): string {
  return `
  MATCH (u:User {id: $userId})
  RETURN COUNT { ${scope} RETURN DISTINCT i } AS total,
    COLLECT {
      ${scope}
      WITH DISTINCT i
      RETURN {i: i, tags: ${CONTEXT_TAGS}} AS row
      ORDER BY i.position, i.id
      SKIP toInteger($offset) LIMIT toInteger($limit)
    } AS page`
}

const COLLECTION_PAGE = {
  root: collectionPage(COLLECTION_SCOPES.root),
  all: collectionPage(COLLECTION_SCOPES.all),
  box: collectionPage(COLLECTION_SCOPES.box),
  subtree: collectionPage(COLLECTION_SCOPES.subtree),
}

/** One wishlist-context row for the item bound to `i`, with its target box (and the name, when it is the user's). */
const WISHLIST_CONTEXT_ROW = `{
      i: i,
      tags: ${CONTEXT_TAGS},
      target: COLLECT { MATCH (i)-[:WISHLIST_FOR]->(x:Box) RETURN x {.id, .name, .user_id} AS x }[0]
    }`

const WISHLIST_SCOPES = {
  ids: `MATCH (u)-[:OWNS]->(i:Item {user_id: $userId}) WHERE i.is_wishlist = true AND i.id IN $ids`,
  all: `MATCH (u)-[:OWNS]->(i:Item {user_id: $userId}) WHERE i.is_wishlist = true`,
  box: `MATCH (u)-[:OWNS]->(:Box {id: $boxId, user_id: $userId})<-[:WISHLIST_FOR]-(i:Item {user_id: $userId})
        WHERE i.is_wishlist = true`,
  untargeted: `MATCH (u)-[:OWNS]->(i:Item {user_id: $userId})
               WHERE i.is_wishlist = true AND NOT EXISTS { MATCH (i)-[:WISHLIST_FOR]->(:Box) }`,
} as const

function wishlistPage(scope: string, paginate: boolean): string {
  return `
  MATCH (u:User {id: $userId})
  RETURN COUNT { ${scope} RETURN i } AS total,
    COLLECT {
      ${scope}
      RETURN ${WISHLIST_CONTEXT_ROW} AS row
      ORDER BY i.created_at DESC, i.id DESC
      ${paginate ? "SKIP toInteger($offset) LIMIT toInteger($limit)" : ""}
    } AS page`
}

const WISHLIST_PAGE = {
  ids: wishlistPage(WISHLIST_SCOPES.ids, false),
  all: wishlistPage(WISHLIST_SCOPES.all, true),
  box: wishlistPage(WISHLIST_SCOPES.box, true),
  untargeted: wishlistPage(WISHLIST_SCOPES.untargeted, true),
}

/** Graph ids are stored lower-case and compared exactly; Postgres compares uuids without regard to case. */
function lowerIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter(isUuid).map((id) => id.toLowerCase())))
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  return typeof value === "number" ? value : Number(value)
}

function tagLinks(value: unknown): ContextTagLink[] {
  return ((value as { id: string; name: string }[] | null) ?? []).map((tag) => ({ tag: { id: tag.id, name: tag.name } }))
}

/** `mapItem` prints `updated_at` with `pgTimestamp`, exactly as the apply routes read it back (`listGraphItemUpdatedAt`). */
function toCollectionRow(node: unknown, tags: unknown): CollectionContextRow {
  const item = mapItem(node, null, null)
  return {
    id: item.id as string,
    name: item.name as string,
    description: (item.description as string | null) ?? null,
    current_value: numberOrNull(item.current_value),
    acquisition_price: numberOrNull(item.acquisition_price),
    updated_at: item.updated_at as string,
    item_tags: tagLinks(tags),
  }
}

function toWishlistRow(node: unknown, tags: unknown, targetBoxId: string | null): WishlistContextRow {
  const item = mapItem(node, null, targetBoxId)
  return {
    id: item.id as string,
    name: item.name as string,
    description: (item.description as string | null) ?? null,
    expected_price: numberOrNull(item.expected_price),
    current_value: numberOrNull(item.current_value),
    updated_at: item.updated_at as string,
    wishlist_target_box_id: targetBoxId,
    item_tags: tagLinks(tags),
  }
}

export function createGraphWishlistData(): WishlistData {
  return {
    async listWishlistItems(userId) {
      const rows = await readRows(WISHLIST_ITEMS, { userId })
      return rows.map((row) => mapItemWithEmbedsPlain(row) as WishlistItemRow)
    },

    async resolveCollectionItems(userId, itemIds) {
      const ids = lowerIds(itemIds)
      if (ids.length === 0) return []
      const rows = await readRows(RESOLVE_COLLECTION_ITEMS, { userId, ids })
      return rows.map((row) => toCollectionRow(row.i, row.tags))
    },

    async pageCollectionItems(userId, { boxId, includeDescendants, offset, limit }) {
      const params = { userId, offset, limit } as Record<string, unknown>
      let cypher: string
      if (boxId) {
        if (!isUuid(boxId)) return { rows: [], total: 0 }
        params.boxId = boxId.toLowerCase()
        cypher = includeDescendants ? COLLECTION_PAGE.subtree : COLLECTION_PAGE.box
      } else {
        cypher = includeDescendants ? COLLECTION_PAGE.all : COLLECTION_PAGE.root
      }
      const [row] = await readRows(cypher, params)
      const page = ((row?.page as GraphRow[] | null) ?? []).map((entry) => toCollectionRow(entry.i, entry.tags))
      return { rows: page, total: Number(row?.total ?? 0) }
    },

    async readWishlistContext(userId, { itemIds, all, boxId, offset, limit }) {
      const params = { userId, offset, limit } as Record<string, unknown>
      let cypher: string
      if (itemIds) {
        const ids = lowerIds(itemIds)
        if (ids.length === 0) return { rows: [], total: 0, boxNames: {} }
        params.ids = ids
        cypher = WISHLIST_PAGE.ids
      } else if (all) {
        cypher = WISHLIST_PAGE.all
      } else if (boxId) {
        if (!isUuid(boxId)) return { rows: [], total: 0, boxNames: {} }
        params.boxId = boxId.toLowerCase()
        cypher = WISHLIST_PAGE.box
      } else {
        cypher = WISHLIST_PAGE.untargeted
      }
      const [row] = await readRows(cypher, params)
      const boxNames: Record<string, string> = {}
      const rows = ((row?.page as GraphRow[] | null) ?? []).map((entry) => {
        const target = entry.target as { id: string; name: string; user_id: string } | null
        if (target && target.user_id === userId) boxNames[target.id] = target.name
        return toWishlistRow(entry.i, entry.tags, target ? target.id : null)
      })
      return { rows, total: itemIds ? rows.length : Number(row?.total ?? 0), boxNames }
    },
  }
}
