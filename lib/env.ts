/**
 * Every environment variable the app reads, in one place. Values are read at
 * call time, not at import, so tests can stub `process.env` per case and a
 * missing variable fails where it is used with a message naming it.
 *
 * `readEnv` / `requireEnv` look the name up dynamically, so they only see
 * server env. Client bundles get `NEXT_PUBLIC_*` values only when the access
 * is written out literally; the `public*` getters below do that.
 */

/** Names the server reads. Add a name here before reading it. */
export const ENV_NAMES = [
  "CI",
  "CRON_SECRET",
  "DATA_BACKEND",
  "GRAPH_LOCAL_NEO4J_URI",
  "GRAPH_LOCAL_PG_URL",
  "GRAPH_LOCAL_POSTGREST_URL",
  "GRAPH_OWNS_STORAGE",
  "MEDIA_GC_DEV_WAKEUP",
  "MEDIA_GC_WORKER_SECRET",
  "MODERATION_CORS_ORIGINS",
  "MODERATION_EMAIL_FROM",
  "MODERATOR_EMAILS",
  "NEO4J_DATABASE",
  "NEO4J_PASSWORD",
  "NEO4J_POOL_SIZE",
  "NEO4J_URI",
  "NEO4J_USERNAME",
  "NEXT_PUBLIC_APP_URL",
  "NEXT_PUBLIC_DATA_BACKEND",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_RUNTIME",
  "NODE_ENV",
  "RESEND_API_KEY",
  "SERPAPI_API_KEY",
  "SHARING_CURSOR_SECRET",
  "SOCIAL_MUTATIONS_ENABLED",
  "SOCIAL_PUBLIC_READS_ENABLED",
  "SOCIAL_SHARING_EDITS_ENABLED",
  "SUPABASE_SERVICE_ROLE_KEY",
  "TURNSTILE_SITEKEY",
  "TZ",
  "VERCEL",
  "WRITES_FROZEN",
] as const

export type EnvName = (typeof ENV_NAMES)[number]

/** Thrown by `requireEnv` when a variable the code cannot run without is unset or empty. */
export class MissingEnvError extends Error {
  readonly code = "missing_env"

  constructor(readonly variable: EnvName) {
    super(`Missing environment variable ${variable}`)
    this.name = "MissingEnvError"
  }
}

/** The raw value, or undefined when unset or empty. Not trimmed: secrets are compared as set. */
export function readEnv(name: EnvName): string | undefined {
  const value = process.env[name]
  return value === undefined || value === "" ? undefined : value
}

/** The value, or a `MissingEnvError` naming the variable. Use instead of `process.env.X!`. */
export function requireEnv(name: EnvName): string {
  const value = readEnv(name)
  if (value === undefined) throw new MissingEnvError(name)
  return value
}

/** A boolean flag: on when the value is `true` in any case, ignoring surrounding spaces. Off otherwise. */
export function envFlag(name: EnvName): boolean {
  return readEnv(name)?.trim().toLowerCase() === "true"
}

/** Bearer secret Vercel cron sends to `/api/judge/sweep`, `/api/media/gc` and `/api/health`. */
export function cronSecret(): string | undefined {
  return readEnv("CRON_SECRET")
}

/** Supabase project URL. Literal access so client bundles get it inlined. */
export function publicSupabaseUrl(): string {
  const value = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!value) throw new MissingEnvError("NEXT_PUBLIC_SUPABASE_URL")
  return value
}

/** Supabase anon key. Literal access so client bundles get it inlined. */
export function publicSupabaseAnonKey(): string {
  const value = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!value) throw new MissingEnvError("NEXT_PUBLIC_SUPABASE_ANON_KEY")
  return value
}
