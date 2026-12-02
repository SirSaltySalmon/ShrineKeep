/**
 * Copy the display name from the graph to `public.users.name`.
 *
 * In neo4j mode the `User` node is the record for the display name, but
 * layouts, emails and other Postgres readers still read `users.name`. Every
 * graph write of the name calls this once the graph statement has committed.
 *
 * Best effort: the graph save has already committed, so a failure here must
 * not turn the save into an error (the caller would retry with a revision that
 * is already stale). It is logged instead; the next save writes the name again.
 */
export async function copyDisplayNameToPostgres(userId: string, name: string): Promise<void> {
  try {
    // Imported here so tests and scripts that never reach this point need no Supabase credentials.
    const { createSupabaseServiceClient } = await import("@/lib/supabase/service")
    const { error } = await createSupabaseServiceClient()
      .from("users")
      .update({ name, updated_at: new Date().toISOString() })
      .eq("id", userId)
    if (error) throw error
  } catch (error) {
    console.error("account: users.name not updated in Postgres after the graph write", error)
  }
}
