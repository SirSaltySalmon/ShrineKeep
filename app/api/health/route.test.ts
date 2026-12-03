import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const { readRows, readGraphSchemaStatus, usersSelect, isGraphConfigured } = vi.hoisted(() => ({
  readRows: vi.fn(),
  readGraphSchemaStatus: vi.fn(),
  usersSelect: vi.fn(),
  isGraphConfigured: vi.fn(() => true),
}))

vi.mock("@/lib/graph/tx", () => ({ readRows }))
vi.mock("@/lib/graph/driver", () => ({ isGraphConfigured }))
vi.mock("@/lib/graph/schema-status", () => ({ readGraphSchemaStatus }))
vi.mock("@/lib/supabase/service", () => ({
  createSupabaseServiceClient: () => ({
    from: () => ({ select: () => ({ limit: usersSelect }) }),
  }),
}))

import { GET } from "./route"

const SECRET = "x".repeat(40)

function request(authorization?: string): NextRequest {
  return new NextRequest("http://localhost/api/health", {
    headers: authorization ? { authorization } : {},
  })
}

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.stubEnv("DATA_BACKEND", "neo4j")
    vi.stubEnv("CRON_SECRET", SECRET)
    readRows.mockReset().mockResolvedValue([{ ok: 1 }])
    readGraphSchemaStatus.mockReset().mockResolvedValue({ missing: [], notOnline: [] })
    usersSelect.mockReset().mockResolvedValue({ data: [], error: null })
    isGraphConfigured.mockReset().mockReturnValue(true)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("answers ok with no detail for an anonymous caller", async () => {
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toContain("no-store")
    expect(await response.json()).toEqual({ status: "ok" })
    // Probes keep their failures out of Sentry.
    expect(readRows).toHaveBeenCalledWith(expect.any(String), {}, expect.objectContaining({ report: false }))
    expect(readGraphSchemaStatus).toHaveBeenCalledWith(expect.objectContaining({ report: false }))
  })

  it("answers degraded when the graph is down, still without detail", async () => {
    readRows.mockRejectedValue(
      Object.assign(new Error("connection refused to secret-host"), { code: "ServiceUnavailable" })
    )
    const response = await GET(request())
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body).toEqual({ status: "degraded" })
    expect(readGraphSchemaStatus).not.toHaveBeenCalled()
  })

  it("gives the detail only with the bearer secret, and never an error message", async () => {
    readRows.mockRejectedValue(
      Object.assign(new Error("connection refused to secret-host"), { code: "ServiceUnavailable" })
    )

    const wrong = await (await GET(request("Bearer wrong"))).json()
    expect(wrong).toEqual({ status: "degraded" })

    const response = await GET(request(`Bearer ${SECRET}`))
    const body = await response.json()
    expect(body.status).toBe("degraded")
    expect(body.backend).toBe("neo4j")
    expect(body.checks.graph).toMatchObject({ state: "down", error: "ServiceUnavailable" })
    expect(body.checks.postgres).toMatchObject({ state: "up" })
    expect(body.checks.schema).toEqual({ state: "skipped" })
    expect(JSON.stringify(body)).not.toContain("secret-host")
  })

  it("is degraded when the graph lacks part of the schema", async () => {
    readGraphSchemaStatus.mockResolvedValue({ missing: ["photo_storage_path"], notOnline: [] })
    const response = await GET(request(`Bearer ${SECRET}`))
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.checks.schema).toMatchObject({
      state: "down",
      error: "schema_incomplete",
      missing: ["photo_storage_path"],
    })
  })

  it("is degraded when Postgres fails", async () => {
    usersSelect.mockResolvedValue({ data: null, error: { code: "PGRST301", message: "jwt secret" } })
    const response = await GET(request(`Bearer ${SECRET}`))
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.checks.postgres).toMatchObject({ state: "down", error: "PGRST301" })
    expect(JSON.stringify(body)).not.toContain("jwt secret")
  })

  it("in supabase mode skips an unconfigured graph and checks no schema", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    isGraphConfigured.mockReturnValue(false)
    const response = await GET(request(`Bearer ${SECRET}`))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.checks.graph).toEqual({ state: "skipped" })
    expect(body.checks.schema).toBeUndefined()
    expect(readRows).not.toHaveBeenCalled()
  })

  it("in supabase mode a configured graph that is down does not degrade the answer", async () => {
    vi.stubEnv("DATA_BACKEND", "supabase")
    readRows.mockRejectedValue(new Error("down"))
    const response = await GET(request())
    expect(response.status).toBe(200)
  })
})
