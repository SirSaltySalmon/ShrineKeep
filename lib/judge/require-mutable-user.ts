import { NextResponse } from "next/server"
import type { User } from "@supabase/supabase-js"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { assertSandboxNotExpired } from "@/lib/judge/sandbox"

type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

export const WRITES_FROZEN_MESSAGE =
  "ShrineKeep is read-only for a few minutes while we move your data. Nothing has been lost; please try again shortly."

/**
 * `WRITES_FROZEN=true` during the cutover (docs/neo4j-cutover.md): every route
 * that goes through `requireMutableUser()` answers 503. The write entry points
 * that authenticate another way (social mutations, box sharing, profile
 * settings, judge sandbox entry and restart, moderator ban and storage purge)
 * check `writesFrozen()` themselves and answer `writesFrozenResponse()`;
 * `writes-frozen.test.ts` fails when a write route has neither. Direct
 * browser writes to Postgres in supabase mode are stopped separately, by
 * revoking the table grants.
 */
export function writesFrozen(): boolean {
  return process.env.WRITES_FROZEN?.trim().toLowerCase() === "true"
}

export function writesFrozenResponse(): NextResponse {
  return NextResponse.json(
    { error: WRITES_FROZEN_MESSAGE, code: "writes_frozen" },
    { status: 503, headers: { "Retry-After": "300" } }
  )
}

export async function requireMutableUser(): Promise<
  | { ok: true; supabase: Supabase; user: User }
  | { ok: false; response: NextResponse }
> {
  if (writesFrozen()) {
    return { ok: false, response: writesFrozenResponse() }
  }
  const supabase = await createSupabaseServerClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    }
  }
  const expired = await assertSandboxNotExpired(supabase, user.id)
  if (!expired.ok) {
    return {
      ok: false,
      response: NextResponse.json({ error: expired.error }, { status: expired.status }),
    }
  }
  return { ok: true, supabase, user }
}
