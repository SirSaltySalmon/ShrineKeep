# Refactor backlog

What the December 2026 maintainability refactor is doing, and what it deliberately leaves for later. The rules it works toward are in [coding-standards.md](./coding-standards.md); the problems it removes are in [code-smells.md](./code-smells.md).

## In progress

Work lands on the `refactor/maintainability` branch in four waves and reaches `main` as one final pull request.

| Wave | Units | Purpose |
|---|---|---|
| 0 | Tooling and format; server kit; client kit; docs refresh | Formatter, lint rules, hooks, shared helpers that later units adopt |
| 1 | 6 server units (items; boxes/dashboard/stats; tags/search/wishlist/agent; sharing/social/media; account/billing/moderation; graph/scripts/bench) and 8 client units (item editing; agent/WebMCP; search; settings; social/public profile; landing/auth; moderation/boneyard; collection primitives) | Adopt the kits, thin the routes, split the large components |
| 2 | Dashboard shell; wishlist; server layering | Units that consume what Wave 1 created |
| 3 | Sweep and ratchet | Split `lib/utils.ts`, delete dead exports, lint to zero warnings, promote warnings to errors |

Rules for the refactor itself: behaviour stays the same (routes, status codes, response bodies, exported names); every unit replaces the source-text tests covering its files with behavioural ones; no unit deletes a data-backend implementation.

## Deferred, with reasons

| Item | Why it is not in this batch | What unblocks it |
|---|---|---|
| **Retire the Supabase domain backend** (`lib/data/*/supabase.ts`, the supabase branches of `client.ts`, `getDataBackend()` and its 56 call sites, about 1.5k lines plus tests) | All cutover code is merged, but the code still defaults to `supabase`, and the cutover runbook names the Supabase path as the only rollback. Deleting it removes that rollback, which is an owner decision | Owner confirms production runs on Neo4j and the rollback window is closed (runbook step 15 done) |
| Generated Supabase `Database` types | Generating them needs Docker or access to the project | Either of those on the machine doing the work |
| `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` | Each adds hundreds of errors (about 1,550 indexed accesses, 1,157 optional properties) | A dedicated pass per flag |
| `(app)` route group for the signed-in layouts | Moves four routes' files; four layouts repeat the same get-user-and-redirect code | A quiet period with no open feature branches |
| Server-side search pagination | A behaviour and API change, not a refactor | Product decision |
| Unused Capacitor and PostHog packages | They signal product intent (mobile shell, analytics), so removing them is not hygiene | Product decision |
| `engines` field in `package.json` | It would change the Node version Vercel builds with | Check the Vercel project's Node setting first |
| Playwright in CI | Needs a seeded test project and secrets in GitHub | A dedicated test Supabase project |
| Coverage thresholds in CI | No baseline is recorded yet | Measure after the refactor, then set the floor there |
| Dependabot and `npm audit` in CI | Separate from code structure | Any time |
| Sentry DSN from env | It is hardcoded in three config files, so development errors reach the production project | Any time |
| `/monitoring` tunnel route and the proxy matcher | `next.config.js` warns about it in a comment | Review with the Sentry setup |
| Branch protection on `main` | A GitHub setting on a public repo; `main` is unprotected | Owner enables it |
