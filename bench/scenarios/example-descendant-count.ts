import { defineScenario } from "../lib/scenario"

/**
 * WORKED EXAMPLE of a scenario: how many boxes sit under the user's largest
 * top-level box. Shows the three contenders and the equality check.
 */
export default defineScenario<{ boxId: string }, number>({
  name: "example-descendant-count",
  title: "Count every box nested under one top-level box",
  notes: "App path: one PostgREST round trip per tree level, as lib/api/copy-expand.ts fetchSubtreeBoxIds does today.",

  async setup(ctx) {
    // The top-level box with the most descendants, so the walk is as deep as the data allows.
    const rows = await ctx.sql<{ id: string }>(
      `WITH RECURSIVE tree AS (
         SELECT id, id AS root FROM public.boxes WHERE user_id = $1 AND parent_box_id IS NULL
         UNION ALL
         SELECT child.id, tree.root FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id
       )
       SELECT root AS id FROM tree GROUP BY root ORDER BY count(*) DESC, root LIMIT 1`,
      [ctx.focusUserId]
    )
    return { boxId: rows[0].id }
  },

  contenders: {
    async app(ctx, { boxId }) {
      let level = [boxId]
      let total = 0
      while (level.length > 0) {
        const { data, error } = await ctx.supabase
          .from("boxes")
          .select("id")
          .in("parent_box_id", level)
          .eq("user_id", ctx.focusUserId)
        if (error) throw error
        level = (data ?? []).map((row) => row.id as string)
        total += level.length
      }
      return total
    },
    async sql(ctx, { boxId }) {
      const rows = await ctx.sql<{ n: number }>(
        `WITH RECURSIVE tree AS (
           SELECT id FROM public.boxes WHERE parent_box_id = $2 AND user_id = $1
           UNION ALL
           SELECT child.id FROM public.boxes child JOIN tree ON child.parent_box_id = tree.id WHERE child.user_id = $1
         )
         SELECT count(*)::int AS n FROM tree`,
        [ctx.focusUserId, boxId]
      )
      return rows[0].n
    },
    async cypher(ctx, { boxId }) {
      const rows = await ctx.cypher(
        "MATCH (:Box {id: $boxId, user_id: $userId})<-[:CHILD_OF]-+(descendant:Box) RETURN count(descendant) AS n",
        { boxId, userId: ctx.focusUserId }
      )
      return rows[0].n as number
    },
  },

  normalize: (count) => count,
})
