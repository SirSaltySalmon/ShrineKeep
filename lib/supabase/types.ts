import type { createSupabaseServerClient } from "@/lib/supabase/server"
import type { createSupabaseServiceClient } from "@/lib/supabase/service"

/**
 * Client types, declared once. Import these instead of re-deriving
 * `Awaited<ReturnType<typeof createSupabaseServerClient>>` in each file.
 */

/** The cookie-bound client a route or server component gets from `createSupabaseServerClient()`. */
export type Supabase = Awaited<ReturnType<typeof createSupabaseServerClient>>

/** The service-role client from `createSupabaseServiceClient()`; bypasses RLS. */
export type ServiceSupabase = ReturnType<typeof createSupabaseServiceClient>
