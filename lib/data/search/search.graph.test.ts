import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createParityWorld, seedCollection, type ParityWorld, type SeededCollection } from "@/lib/graph/testing/world"
import { createGraphSearch, SEARCH_RESULT_LIMIT } from "./neo4j"
import { SearchTermRejectedError } from "./postgrest-ilike"
import { createSupabaseSearch } from "./supabase"
import type { ItemRow } from "./types"

type Row = Record<string, unknown>

function byId(a: Row, b: Row): number {
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
}

/** Postgres orders by `position` only, so ties may come back in any order; the graph adds `id`. */
function byPositionThenId(a: Row, b: Row): number {
  const pa = a.position as number | null
  const pb = b.position as number | null
  if (pa !== pb) {
    if (pa === null) return 1
    if (pb === null) return -1
    return pa - pb
  }
  return byId(a, b)
}

/** Embedded arrays have no guaranteed order on either backend. */
function comparable(items: ItemRow[]): Row[] {
  return items
    .map((item) => {
      const out: Row = { ...item }
      if (Array.isArray(item.photos)) out.photos = (item.photos as Row[]).slice().sort(byId)
      if (Array.isArray(item.item_tags)) {
        out.item_tags = (item.item_tags as { tag: Row }[]).slice().sort((a, b) => byId(a.tag, b.tag))
      }
      return out
    })
    .sort(byPositionThenId)
}

type Outcome = { rows: Row[] } | { rejected: true }

async function outcome(read: () => Promise<ItemRow[]>): Promise<Outcome> {
  try {
    return { rows: comparable(await read()) }
  } catch {
    // Supabase answers with PostgREST's 400 / Postgres' error; the graph throws SearchTermRejectedError.
    return { rejected: true }
  }
}

describe("search slice: neo4j matches supabase", () => {
  let world: ParityWorld
  let seeded: SeededCollection
  const graph = createGraphSearch()
  const supabase = () => createSupabaseSearch(world.owner.supabase)

  beforeAll(async () => {
    world = await createParityWorld({ users: 2 })
    seeded = await seedCollection(world, world.owner.id, {
      tags: [
        { name: "Rare", color: "red" },
        { name: "Graded", color: "blue" },
        { name: "Shiny", color: "green" },
      ],
      boxes: [
        {
          name: "Cards",
          items: [
            {
              name: "Pikachu",
              description: "yellow mouse",
              current_value: 12.5,
              tags: ["Rare", "Graded", "Shiny"],
              photos: 3,
            },
            { name: "Charizard", description: "fire dragon", acquisition_date: "2024-02-03", acquisition_price: 40 },
            { name: "50% off promo_card", description: "literal wildcards" },
            { name: "Pik*chu star", description: "an asterisk" },
            { name: "Back\\slash item", description: "C:\\path\\to\\file" },
            { name: "Ends with abc%", description: "trailing percent" },
            { name: "Tiara", description: "a)b in the description" },
            { name: "Onyx", description: "black stone" },
            { name: "Yoyo", description: "string toy" },
            { name: "Notebook", description: "line one\nline two" },
            {
              name: "Mewtwo wish",
              description: "Pikachu evolution, wanted",
              is_wishlist: true,
              tags: ["Rare"],
              photos: 1,
            },
          ],
          children: [
            {
              name: "Promos",
              items: [{ name: "Promo Pikachu", description: "GRADED promo", tags: ["Graded", "Rare"], photos: 2 }],
            },
          ],
        },
      ],
      rootItems: [
        { name: "Loose Ring", description: "gold", tags: ["Rare"], photos: 1, current_value: 300 },
        { name: "Plain Watch", description: "GOLDEN hands" },
        { name: "No description" },
        { name: "Café crème", description: "ÉCLAIR tin" },
        { name: "Dream Ring", is_wishlist: true },
      ],
    })
    await seedCollection(world, world.users[1].id, {
      tags: [{ name: "Theirs" }],
      boxes: [
        {
          name: "Stranger Box",
          items: [{ name: "Stranger Pikachu", description: "gold", tags: ["Theirs"], photos: 1 }],
        },
      ],
      rootItems: [{ name: "Stranger Ring" }, { name: "Stranger wish", is_wishlist: true }],
    })
    await world.syncGraph()
  })

  afterAll(async () => {
    await world.cleanup()
  })

  const TERMS: [string, string][] = [
    ["empty term: every owned, non-wishlist item", ""],
    ["blank term", "   "],
    ["names only", "pikachu"],
    ["names, surrounding spaces", "  ring  "],
    ["descriptions only", "dragon"],
    ["description only, upper case", "GOLD"],
    ["mixed case", "PiKaChU"],
    ["literal-looking %", "50%"],
    ["% as a wildcard", "pik%chu"],
    ["escaped %", "50\\% off"],
    ["_ as one character", "pik_chu"],
    ["_ in the text", "promo_card"],
    ["escaped _", "promo\\_card"],
    ["_ matches a newline", "one_line"],
    ["* is PostgREST's %", "pik*chu"],
    ["escaped * becomes a literal %", "abc\\*"],
    ["backslash escaping a letter", "back\\slash"],
    ["double backslash is one literal backslash", "back\\\\slash"],
    ["trailing backslash escapes the closing %", "abc\\"],
    ["path with backslashes", "c:\\\\path"],
    ["regex metacharacters are literal", "(.*)"],
    ["opening parenthesis", "a(b"],
    ["closing parenthesis cuts the value", "a)b"],
    ["closing parenthesis alone", ")"],
    ["comma and a second condition", "x,name.ilike.y"],
    ["comma PostgREST cannot parse", "a,b"],
    ["comma introducing another column", "x,current_value.gt.5"],
    ["backslash before the cut", "ring\\)"],
    ["quotes", '"ring"'],
    ["non-ASCII, other case", "CAFÉ"],
    ["non-ASCII in descriptions", "éclair"],
    ["no matches", "nothing matches this"],
    ["wishlist-only text", "wish"],
    ["another user's text", "stranger"],
  ]

  it.each(TERMS)("%s", async (_label, term) => {
    const fromSupabase = await outcome(() => supabase().searchItems(world.owner.id, term))
    const fromGraph = await outcome(() => graph.searchItems(world.owner.id, term))
    expect(fromGraph).toEqual(fromSupabase)
  })

  it("returns photos, tags and box ids in PostgREST's shape", async () => {
    const item = (await graph.searchItems(world.owner.id, "Pikachu")).filter((row) => row.name === "Pikachu")[0]
    expect(item.name).toBe("Pikachu")
    expect(item.box_id).toBe(seeded.boxIds.Cards)
    expect((item.photos as Row[]).length).toBe(3)
    expect(((item.item_tags as { tag: Row }[]).map((link) => link.tag.name) as string[]).sort()).toEqual([
      "Graded",
      "Rare",
      "Shiny",
    ])
  })

  it("orders by position and covers every box, with no wishlist items", async () => {
    const all = await graph.searchItems(world.owner.id, "")
    const positions = all.map((item) => item.position as number)
    expect(positions).toEqual(positions.slice().sort((a, b) => a - b))
    const names = all.map((item) => item.name).sort()
    expect(names).toContain("Promo Pikachu")
    expect(names).toContain("Loose Ring")
    expect(names).not.toContain("Mewtwo wish")
    expect(names).not.toContain("Dream Ring")
    expect(all).toHaveLength(15)
  })

  it("matches the expected items for the PostgREST quirks", async () => {
    const names = async (term: string) => (await graph.searchItems(world.owner.id, term)).map((i) => i.name).sort()
    expect(await names("GOLD")).toEqual(["Loose Ring", "Plain Watch"])
    expect(await names("50\\% off")).toEqual(["50% off promo_card"])
    expect(await names("abc\\")).toEqual(["Ends with abc%"])
    expect(await names("a)b")).toEqual(["Tiara"])
    expect(await names("x,name.ilike.y")).toEqual(["Onyx", "Yoyo"])
    await expect(graph.searchItems(world.owner.id, "a,b")).rejects.toBeInstanceOf(SearchTermRejectedError)
  })

  it("caps the result at the limit, keeping the first items in search order", async () => {
    expect(SEARCH_RESULT_LIMIT).toBe(1000)
    const all = await graph.searchItems(world.owner.id, "")
    const capped = await createGraphSearch({ limit: 4 }).searchItems(world.owner.id, "")
    expect(capped).toHaveLength(4)
    expect(capped.map((item) => item.id)).toEqual(all.slice(0, 4).map((item) => item.id))
    const filtered = await graph.searchItems(world.owner.id, "pikachu")
    const filteredCapped = await createGraphSearch({ limit: 1 }).searchItems(world.owner.id, "pikachu")
    expect(filtered.length).toBeGreaterThan(1)
    expect(filteredCapped.map((item) => item.id)).toEqual([filtered[0].id])
  })

  it("never returns another user's items, in either direction", async () => {
    const other = world.users[1].id
    expect(await graph.searchItems(world.owner.id, "stranger")).toEqual([])
    const ownAll = await graph.searchItems(world.owner.id, "")
    expect(ownAll.every((item) => item.user_id === world.owner.id)).toBe(true)
    const theirs = (await graph.searchItems(other, "")).map((item) => item.name).sort()
    expect(theirs).toEqual(["Stranger Pikachu", "Stranger Ring"])
    expect(await graph.searchItems(other, "Loose")).toEqual([])
    // Same as RLS gives the owner's signed-in client for the other user's id.
    expect(await supabase().searchItems(other, "")).toEqual([])
  })
})
