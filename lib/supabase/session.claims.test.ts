import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { createServerClient } from "@supabase/ssr"
import { describe, expect, it } from "vitest"
import { readSessionUser, readTokenUser } from "./session"

/**
 * End-to-end check of the session read path against the real `@supabase/ssr`
 * and `@supabase/auth-js` code, with no network and no Auth server: the session
 * sits in an in-memory cookie jar exactly as the browser would send it, and
 * `fetch` is a stub that serves the project's JWKS and counts every request.
 *
 * Each test uses its own hostname, so its own storage key, so auth-js's
 * module-level JWKS cache (keyed by storage key) does not leak between tests.
 */

const USER_ID = "8f6f2a52-3d5c-4b8e-9a51-0c2d6a2b7e11"
const EMAIL = "reader@example.test"
const HS_SECRET = "local-test-secret-that-is-at-least-32-bytes"

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url")
}

function claims(expiresInSeconds: number) {
  const now = Math.floor(Date.now() / 1000)
  return {
    aud: "authenticated",
    sub: USER_ID,
    email: EMAIL,
    role: "authenticated",
    iat: now - 10,
    exp: now + expiresInSeconds,
    session_id: "0d2c4f1e-6a3b-4e5f-8a9b-1c2d3e4f5a6b",
    is_anonymous: false,
    app_metadata: { provider: "email" },
    user_metadata: {},
  }
}

function signEs256(key: KeyObject, kid: string, payload: object): string {
  const head = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid }))
  const body = b64url(JSON.stringify(payload))
  // WebCrypto verifies ECDSA signatures in raw r||s form, which is what JWS uses.
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" })
  return `${head}.${body}.${b64url(signature)}`
}

function signHs256(payload: object): string {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const body = b64url(JSON.stringify(payload))
  const signature = createHmac("sha256", HS_SECRET).update(`${head}.${body}`).digest()
  return `${head}.${body}.${b64url(signature)}`
}

/** A Supabase project with no Auth server behind it: JWKS and `/user` are answered here and counted. */
function fakeProject(host: string, jwks: object) {
  const url = `http://${host}.test`
  const calls = { jwks: 0, user: 0, other: [] as string[] }
  const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const path = new URL(href).pathname
    if (path === "/auth/v1/.well-known/jwks.json") {
      calls.jwks += 1
      return Response.json(jwks)
    }
    if (path === "/auth/v1/user") {
      calls.user += 1
      return Response.json({
        id: USER_ID,
        aud: "authenticated",
        email: EMAIL,
        app_metadata: {},
        user_metadata: {},
        created_at: new Date().toISOString(),
      })
    }
    calls.other.push(path)
    return Response.json({ message: "unexpected request" }, { status: 500 })
  }

  /** A fresh server client per request, as `createSupabaseServerClient` makes one, over the same cookie. */
  function clientWithSession(accessToken: string) {
    const session = {
      access_token: accessToken,
      refresh_token: "refresh-token-not-used",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: USER_ID,
        aud: "authenticated",
        email: EMAIL,
        app_metadata: {},
        user_metadata: {},
        created_at: "2026-01-01T00:00:00Z",
      },
    }
    const jar = [{ name: `sb-${host}-auth-token`, value: JSON.stringify(session) }]
    return createServerClient(url, "anon-key-not-used", {
      cookies: {
        getAll: () => jar,
        setAll: () => {},
      },
      global: { fetch: fetchStub as typeof fetch },
    })
  }

  return { calls, clientWithSession }
}

function es256Key(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }
  return { privateKey, jwks: { keys: [jwk] } }
}

describe("readSessionUser against the real Supabase client", () => {
  it("verifies an ES256 session locally: no Auth server call, one JWKS fetch across three checks", async () => {
    const kid = "es256-test-key"
    const { privateKey, jwks } = es256Key(kid)
    const project = fakeProject("es256local", jwks)
    const token = signEs256(privateKey, kid, claims(3600))

    for (let i = 0; i < 3; i++) {
      const supabase = project.clientWithSession(token)
      expect(await readSessionUser(supabase.auth)).toEqual({ id: USER_ID, email: EMAIL })
    }

    expect(project.calls.user).toBe(0)
    expect(project.calls.jwks).toBe(1)
    expect(project.calls.other).toEqual([])
  })

  it("rejects an ES256 token signed by a key the project does not publish", async () => {
    const kid = "es256-test-key"
    const published = es256Key(kid)
    const forger = es256Key(kid)
    const project = fakeProject("es256forged", published.jwks)
    const supabase = project.clientWithSession(signEs256(forger.privateKey, kid, claims(3600)))

    expect(await readSessionUser(supabase.auth)).toBeNull()
    expect(project.calls.user).toBe(0)
  })

  it("falls back to the Auth server for an HS256 session, once per check", async () => {
    const project = fakeProject("hs256fallback", { keys: [] })
    const token = signHs256(claims(3600))

    for (let i = 0; i < 2; i++) {
      const supabase = project.clientWithSession(token)
      expect(await readSessionUser(supabase.auth)).toEqual({ id: USER_ID, email: EMAIL })
    }

    expect(project.calls.user).toBe(2)
    expect(project.calls.jwks).toBe(0)
  })

  it("returns null instead of throwing for an expired explicitly passed JWT", async () => {
    const kid = "es256-test-key"
    const { privateKey, jwks } = es256Key(kid)
    const project = fakeProject("es256expired", jwks)
    const supabase = project.clientWithSession(signEs256(privateKey, kid, claims(3600)))
    const expired = signEs256(privateKey, kid, claims(-60))

    // The real client throws a plain Error here; the wrapper must swallow it.
    await expect(supabase.auth.getClaims(expired)).rejects.toThrow()
    expect(await readTokenUser(supabase.auth, expired)).toBeNull()
    expect(project.calls.user).toBe(0)
  })
})
