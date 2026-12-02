/**
 * Audience levels, narrowest first. In Postgres this order is the declaration
 * order of the `sharing_audience` enum; here it has to be spelled out.
 */
export const AUDIENCE_ORDER = ["private", "friends", "public"] as const
export type GraphAudience = (typeof AUDIENCE_ORDER)[number]

export function audienceRank(audience: string): number {
  const rank = AUDIENCE_ORDER.indexOf(audience as GraphAudience)
  return rank < 0 ? 0 : rank
}

/** The narrower of two audiences: `least()` over the enum in SQL. */
export function narrowerAudience(a: GraphAudience, b: GraphAudience): GraphAudience {
  return audienceRank(a) <= audienceRank(b) ? a : b
}

/** A Cypher expression giving the rank (0, 1, 2) of an audience-valued expression. Missing counts as private. */
export function audienceRankCypher(expression: string): string {
  return `CASE ${expression} WHEN 'public' THEN 2 WHEN 'friends' THEN 1 ELSE 0 END`
}
