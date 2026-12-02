import { normalizeItem } from "../../lib/utils"
import { defineScenario, type BenchContext } from "../lib/scenario"
import {
  assertNotTruncated,
  CYPHER_ITEM_MAP,
  ITEM_EMBED_SELECT,
  itemFingerprint,
  itemsFromGraph,
  itemsFromSql,
  SQL_ITEM_WITH_EMBEDS,
  type LoadedItem,
} from "./items-shared"

/**
 * Collection-wide item reads of the search page (app/dashboard/search/search-results-client.tsx):
 * one PostgREST call over every collection item, text match in the database,
 * every other filter in the browser.
 */

interface TagParams {
  tagIds: string[]
  /** Every collection item: what the search page fetches before filtering by tag. */
  collectionItems: number
}

const tagFilter = defineScenario<TagParams, LoadedItem[]>({
  name: "items-tag-filter-collection",
  title: "Collection items carrying any of two tags (search page tag filter, no text)",
  notes:
    "App path: the search page loads every collection item with embeds in one PostgREST call, then keeps the items carrying any include-tag in the browser. Past 1000 collection items PostgREST returns only the first 1000 rows, so the app answer is wrong (reported as FAILS). SQL and Cypher filter in the database.",
  async setup(ctx) {
    const tags = await ctx.sql<{ id: string }>(
      "SELECT id FROM public.tags WHERE user_id = $1 ORDER BY name, id LIMIT 2",
      [ctx.focusUserId]
    )
    const total = await ctx.sql<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.items WHERE user_id = $1 AND NOT is_wishlist",
      [ctx.focusUserId]
    )
    if (tags.length === 0) throw new Error("setup: the focus user has no tags")
    return { tagIds: tags.map((tag) => tag.id), collectionItems: total[0].n }
  },
  contenders: {
    async app(ctx, { tagIds, collectionItems }) {
      const { data, error } = await ctx.supabase
        .from("items")
        .select(ITEM_EMBED_SELECT)
        .eq("user_id", ctx.focusUserId)
        .eq("is_wishlist", false)
        .order("position", { ascending: true })
      if (error) throw error
      assertNotTruncated("collection items", (data ?? []).length, collectionItems)
      const includeSet = new Set(tagIds)
      return (data ?? [])
        .map((row) => normalizeItem(row as Record<string, unknown>) as unknown as LoadedItem)
        .filter((item) => item.tags?.some((tag) => includeSet.has(tag.id)))
    },
    async sql(ctx, { tagIds }) {
      const rows = await ctx.sql<{ item: Record<string, unknown> }>(
        `SELECT ${SQL_ITEM_WITH_EMBEDS} AS item FROM public.items i
         WHERE i.user_id = $1 AND NOT i.is_wishlist
           AND EXISTS (SELECT 1 FROM public.item_tags it WHERE it.item_id = i.id AND it.tag_id = ANY($2::uuid[]))
         ORDER BY i.position`,
        [ctx.focusUserId, tagIds]
      )
      return itemsFromSql(rows)
    },
    async cypher(ctx, { tagIds }) {
      // Start from the tags (indexed by id, owned by the user) and walk back to the items.
      const rows = await ctx.cypher(
        `MATCH (u:User {id: $userId})-[:OWNS]->(t:Tag) WHERE t.id IN $tagIds
         MATCH (t)<-[:TAGGED]-(i:Item)
         WHERE i.user_id = $userId AND NOT i.is_wishlist
         WITH DISTINCT i
         RETURN ${CYPHER_ITEM_MAP} AS row
         ORDER BY i.position`,
        { tagIds, userId: ctx.focusUserId }
      )
      return itemsFromGraph(rows.map((row) => row.row))
    },
  },
  normalize: itemFingerprint,
})

interface SearchParams {
  q: string
  /** Matching collection items, to catch a PostgREST row cap. */
  expected: number
}

/** A realistic query: two words of an item name, matching about 1 item in 400. */
const SEARCH_TEXT = "golden coin"

async function searchSetup(ctx: BenchContext): Promise<SearchParams> {
  const rows = await ctx.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.items
     WHERE user_id = $1 AND NOT is_wishlist AND (name ILIKE '%' || $2 || '%' OR description ILIKE '%' || $2 || '%')`,
    [ctx.focusUserId, SEARCH_TEXT]
  )
  return { q: SEARCH_TEXT, expected: rows[0].n }
}

const searchText = defineScenario<SearchParams, LoadedItem[]>({
  name: "items-search-text",
  title: 'Search collection items by text ("golden coin", substring, case-insensitive)',
  notes:
    "App path: the search page's one PostgREST call, `.or(name.ilike.%q%,description.ilike.%q%)` with embeds. SQL: the same ILIKE (no trigram index, so a scan of the user's items). Cypher: toLower(...) CONTAINS toLower($q), exact parity with ILIKE for this ASCII query; also a scan of the user's items.",
  setup: searchSetup,
  contenders: {
    async app(ctx, { q, expected }) {
      const { data, error } = await ctx.supabase
        .from("items")
        .select(ITEM_EMBED_SELECT)
        .eq("user_id", ctx.focusUserId)
        .eq("is_wishlist", false)
        .or(`name.ilike.%${q}%,description.ilike.%${q}%`)
        .order("position", { ascending: true })
      if (error) throw error
      assertNotTruncated("search results", (data ?? []).length, expected)
      return (data ?? []).map((row) => normalizeItem(row as Record<string, unknown>) as unknown as LoadedItem)
    },
    async sql(ctx, { q }) {
      const rows = await ctx.sql<{ item: Record<string, unknown> }>(
        `SELECT ${SQL_ITEM_WITH_EMBEDS} AS item FROM public.items i
         WHERE i.user_id = $1 AND NOT i.is_wishlist
           AND (i.name ILIKE '%' || $2 || '%' OR i.description ILIKE '%' || $2 || '%')
         ORDER BY i.position`,
        [ctx.focusUserId, q]
      )
      return itemsFromSql(rows)
    },
    async cypher(ctx, { q }) {
      const rows = await ctx.cypher(
        `MATCH (u:User {id: $userId})-[:OWNS]->(i:Item)
         WHERE NOT i.is_wishlist
           AND (toLower(i.name) CONTAINS toLower($q) OR toLower(coalesce(i.description, '')) CONTAINS toLower($q))
         RETURN ${CYPHER_ITEM_MAP} AS row
         ORDER BY i.position`,
        { q, userId: ctx.focusUserId }
      )
      return itemsFromGraph(rows.map((row) => row.row))
    },
  },
  normalize: itemFingerprint,
})

const searchFulltext = defineScenario<SearchParams, LoadedItem[]>({
  name: "items-search-fulltext",
  title: 'Full-text search of collection items ("golden coin", both words)',
  notes:
    "No app path: the app only does ILIKE. Cypher: the item_text full-text index (Lucene, standard analyzer, no stemming) with `+golden +coin`, then filtered to the user's collection items. SQL: to_tsvector('simple') @@ websearch_to_tsquery('simple'), the closest Postgres analyzer (lower-case, no stemming), with no GIN index in the bench schema, so a scan of the user's items. Both require both words anywhere in name or description; on the synthetic names (`<Adjective> <Noun> <n>`) that is the ILIKE set: setup checks it on Postgres and the runner's equality check covers Cypher.",
  async setup(ctx) {
    // Full-text and ILIKE are different questions; only compare timings when they give the same items.
    const params = await searchSetup(ctx)
    const rows = await ctx.sql<{ same: boolean }>(
      `SELECT array_agg(id ORDER BY id) FILTER (WHERE ft) IS NOT DISTINCT FROM array_agg(id ORDER BY id) FILTER (WHERE ilike_hit) AS same
       FROM (SELECT id,
               to_tsvector('simple', name || ' ' || coalesce(description, '')) @@ websearch_to_tsquery('simple', $2) AS ft,
               (name ILIKE '%' || $2 || '%' OR description ILIKE '%' || $2 || '%') AS ilike_hit
             FROM public.items WHERE user_id = $1 AND NOT is_wishlist) matches`,
      [ctx.focusUserId, params.q]
    )
    if (!rows[0].same) throw new Error("setup: the full-text match set differs from the ILIKE set for this query")
    return params
  },
  contenders: {
    async sql(ctx, { q }) {
      const rows = await ctx.sql<{ item: Record<string, unknown> }>(
        `SELECT ${SQL_ITEM_WITH_EMBEDS} AS item FROM public.items i
         WHERE i.user_id = $1 AND NOT i.is_wishlist
           AND to_tsvector('simple', i.name || ' ' || coalesce(i.description, '')) @@ websearch_to_tsquery('simple', $2)
         ORDER BY i.position`,
        [ctx.focusUserId, q]
      )
      return itemsFromSql(rows)
    },
    async cypher(ctx, { q }) {
      // Every word required; Lucene syntax characters are stripped so the input is plain words.
      const lucene = q
        .replace(/[^A-Za-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => `+${word.toLowerCase()}`)
        .join(" ")
      const rows = await ctx.cypher(
        `CALL db.index.fulltext.queryNodes('item_text', $lucene) YIELD node AS i
         WHERE i.user_id = $userId AND NOT i.is_wishlist
         RETURN ${CYPHER_ITEM_MAP} AS row
         ORDER BY i.position`,
        { lucene, userId: ctx.focusUserId }
      )
      return itemsFromGraph(rows.map((row) => row.row))
    },
  },
  normalize: itemFingerprint,
})

const scenarios = [tagFilter, searchText, searchFulltext]
export default scenarios
