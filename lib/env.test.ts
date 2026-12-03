import { afterEach, describe, expect, it, vi } from "vitest"
import {
  cronSecret,
  envFlag,
  MissingEnvError,
  publicSupabaseAnonKey,
  publicSupabaseUrl,
  readEnv,
  requireEnv,
} from "./env"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("readEnv", () => {
  it("returns the value as set, read at call time", () => {
    vi.stubEnv("SERPAPI_API_KEY", " key ")
    expect(readEnv("SERPAPI_API_KEY")).toBe(" key ")
    vi.stubEnv("SERPAPI_API_KEY", "other")
    expect(readEnv("SERPAPI_API_KEY")).toBe("other")
  })

  it("treats unset and empty the same", () => {
    vi.stubEnv("SERPAPI_API_KEY", "")
    expect(readEnv("SERPAPI_API_KEY")).toBeUndefined()
    vi.stubEnv("SERPAPI_API_KEY", undefined)
    expect(readEnv("SERPAPI_API_KEY")).toBeUndefined()
  })
})

describe("requireEnv", () => {
  it("returns a set value", () => {
    vi.stubEnv("RESEND_API_KEY", "re_123")
    expect(requireEnv("RESEND_API_KEY")).toBe("re_123")
  })

  it("throws a MissingEnvError naming the variable", () => {
    vi.stubEnv("RESEND_API_KEY", "")
    expect(() => requireEnv("RESEND_API_KEY")).toThrow(MissingEnvError)
    expect(() => requireEnv("RESEND_API_KEY")).toThrow("Missing environment variable RESEND_API_KEY")
  })
})

describe("envFlag", () => {
  it.each(["true", "TRUE", " True "])("is on for %j", (value) => {
    vi.stubEnv("WRITES_FROZEN", value)
    expect(envFlag("WRITES_FROZEN")).toBe(true)
  })

  it.each([undefined, "", "false", "1", "yes"])("is off for %j", (value) => {
    vi.stubEnv("WRITES_FROZEN", value)
    expect(envFlag("WRITES_FROZEN")).toBe(false)
  })
})

describe("named getters", () => {
  it("cronSecret reads CRON_SECRET", () => {
    vi.stubEnv("CRON_SECRET", "s3cret")
    expect(cronSecret()).toBe("s3cret")
    vi.stubEnv("CRON_SECRET", "")
    expect(cronSecret()).toBeUndefined()
  })

  it("public Supabase getters return the value or throw naming it", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon")
    expect(publicSupabaseUrl()).toBe("https://example.supabase.co")
    expect(publicSupabaseAnonKey()).toBe("anon")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "")
    expect(publicSupabaseUrl).toThrow("NEXT_PUBLIC_SUPABASE_URL")
    expect(publicSupabaseAnonKey).toThrow("NEXT_PUBLIC_SUPABASE_ANON_KEY")
  })
})
