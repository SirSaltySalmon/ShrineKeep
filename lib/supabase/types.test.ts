import type { SupabaseClient } from "@supabase/supabase-js"
import { describe, expectTypeOf, it } from "vitest"
import type { createSupabaseServerClient } from "@/lib/supabase/server"
import type { ServiceSupabase, Supabase } from "./types"

describe("Supabase client types", () => {
  it("Supabase is what createSupabaseServerClient resolves to", () => {
    expectTypeOf<Supabase>().toEqualTypeOf<Awaited<ReturnType<typeof createSupabaseServerClient>>>()
  })

  it("both clients expose the supabase-js query API", () => {
    expectTypeOf<Supabase["from"]>().toBeFunction()
    expectTypeOf<ServiceSupabase>().toExtend<SupabaseClient>()
  })
})
