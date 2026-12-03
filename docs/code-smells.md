# Code smells in ShrineKeep

A code smell is a pattern that works today and makes the next change slower or riskier. This catalog lists the ones found in an audit of this repo on 2026-12-03 (commit `004533e`), what the industry prefers instead, and what now prevents each one. The rules themselves are in [coding-standards.md](./coding-standards.md).

Counts are from that audit. The "where" lists are starting points for the refactor and are updated as it lands; when a smell is gone, its row stays as the reason the rule exists.

Some lint rules named under "Prevented by" (`no-alert`, `react/no-array-index-key`, `import/no-restricted-paths`) are switched on by the last step of the refactor, once the existing violations are gone. Until then they are enforced in review.

## How to use this

- Writing code: skim the group that matches what you are touching.
- Reviewing: name the smell and link the entry instead of re-arguing it.
- Found a new one: add an entry with a real example from the repo.

## 1. Bloaters

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **God component** – one component owns many unrelated states and flows | Every change risks every flow; cannot be tested in pieces; merge conflicts | Split by responsibility into feature hooks and presentational components | `app/dashboard/dashboard-client.tsx` (1163 lines, 19 `useState`), `components/item-dialog.tsx` (1145, 25 `useState`), `app/settings/settings-client.tsx` (20 `useState` for every tab) | Size targets in standards §6; review |
| **God hook** | Same as above, and harder to see | One hook per concern; pure logic in plain modules | `lib/hooks/use-agent-suggestions.ts` (1109 lines, 7 tools registered inline) | §6 |
| **Long function** | Hard to name, test or reuse any part | Extract named steps; a function does one thing at one level of detail | `runGraphItemPatch` (334 lines), Stripe webhook `POST` (291), `importUsersFromPostgres` (314), settings `PUT` (199) | §6 |
| **Long prop or parameter list** | Callers pass things they do not understand; changes ripple | Group into an object, or move shared values into a context | `ItemGrid` (26 props), `PersonalSettings` (18), `use-dashboard-data` (11 parameters) | §6 |

## 2. Duplication

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Copy-pasted helper** | Fixes land in one copy; copies drift | One module, imported | `isUuid` defined 11 times (regex in 33 files); `type Supabase = Awaited<…>` in 32 files; size-limited body reader 3 times; auth-cookie regex 7 times; `InvalidInputSyntaxError` 4 times | `lib/ids.ts`, `lib/http/`, `lib/supabase/types.ts`; `knip` for the leftovers |
| **Duplicated flow** | A bug fix or rule change must be made in every copy, and one is always missed | A shared hook or domain function | Owner-sharing save in settings, wishlist, box dialog and audience panel; mark-as-acquired in dashboard and wishlist; item-cap check in 6 places; "saved for 3 s" timer 6 times | Shared hooks (`useOwnerSharing`, `useMarkAcquired`, `useSavedFlash`) |
| **Near-duplicate modules** | Same as above at file scale | One module with a parameter | `agent/collection-context` vs `agent/wishlist-context`; `items/suggestions/apply` vs `wishlist/suggestions/apply` | Review |
| **Magic number or string** | The meaning and the other uses are invisible | A named constant defined once | `MAX_PRICE = 99_999_999.99` in 4 routes; `256` tag cap in 3 places; cache header string in 14 places | Standards §4 |
| **Parallel client and server parsers** | The two drift and disagree about what is valid | One parser shared by both sides | `lib/social/client.ts` vs `lib/social/server/read-core.ts` | Review |

## 3. Layering and coupling

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Fat route** – business rules or queries inside a route handler | Rules cannot be reused or tested without HTTP | Route does auth, parse, one call, response | `stripe/webhook`, `settings`, `moderation/ban-user`, `items/paste`; 16 routes query tables directly | Standards §3 |
| **Upward import** | Creates cycles; the lower layer can no longer be understood or tested alone | Dependencies point one way | `lib/data` imports `lib/api` in 11 places while `lib/api` imports `lib/data/*/neo4j` | Standards §2; `import/no-restricted-paths` |
| **Framework leak** | The data layer cannot run outside a request | Only the route layer knows about HTTP | `lib/api/item-cap-error.ts` imports `NextResponse` and is imported by `lib/data` | §2 |
| **Bypassing the dispatcher** | Backend choice is scattered, so changing it means touching every caller | One `index.ts` per data domain | 9 routes and 10 `lib/api` files import `*/neo4j` or `*/supabase` directly; `getDataBackend()` read in 56 files | §2 |
| **UI talking to the database** | Rules and permissions end up in components | Go through the data client or an API route | `dashboard-client.tsx` inserts into `boxes` directly | §2 |
| **Pass-through layer** | A layer that only forwards adds a file to read for nothing | Remove it or give it a job | Most of `lib/services/*` (30-line parse-then-call wrappers) | Review |
| **Feature folder owning shared code** | Nobody looks for generic code inside a feature | Shared code in a shared place | Auth and write-freeze helpers used by 29 routes live in `lib/judge` | §2 |
| **Prop drilling** | Middle components carry props they do not use | Context or a hook | `onCapReached`, `itemCap`, `isPro` passed dashboard → grid → card → dialog | Standards §5 |

## 4. Error handling

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Matching on error message text** | Rewording a message silently changes the HTTP status | Typed errors with a `code` | 7 routes, 18 string comparisons | `HttpError` + wrapper |
| **Leaking internal errors** | Database and driver messages reach users and attackers | Fixed public message, full detail to telemetry | 21 routes return `error.message` in a 500 | Wrapper's error mapper |
| **Swallowed error** | Failures vanish; bugs look like "nothing happened" | Handle it, or report and rethrow | 18 routes catch without logging; `createBox` only logs | Review; `no-empty` |
| **`console` as telemetry** | Not searchable, no context, no alerting | Sentry helpers | 72 `console.error` in routes | `no-console` |
| **Blocking browser dialogs** | `alert`/`confirm` freeze the page, ignore the theme and cannot be tested | Toast and `ConfirmDialog` | 37 `alert()`, 3 `window.confirm()` | `no-alert` |
| **Inconsistent error shape** | Every client call site needs its own parsing | One shape: `{ error, code? }` | 4 different shapes across routes | Standards §3 |
| **Non-constant-time secret check** | Leaks the secret through timing | `timingSafeEqual` | `judge/sweep` used `!==` | `withCron` |

## 5. Type safety

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Unchecked cast of external data** | The type says one thing and the data another; errors surface far away | Parse with a schema at the boundary | 18 `(await request.json()) as T`; no schema library | zod `parseBody` |
| **`any`** | Turns off checking for everything it touches | A real type, or `unknown` plus narrowing | `user: any`, `supabase: any` in dashboard code; RPC result typed `any` | `no-explicit-any` |
| **Double cast (`as unknown as`)** | An admission that the types are wrong | Fix the source type | 87 outside tests; `normalizeItem(...) as unknown as Item[]` in 5 places | Review |
| **Non-null assertion on env** | Crashes at first use with an unhelpful message | Validate once at startup | 8 `process.env.X!`; 55 scattered env reads | `lib/env.ts` |
| **Hand-typed database rows** | Types drift from the schema | Generated types | No generated Supabase `Database` type | Backlog |

## 6. React

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Effect for derived state** | Extra render with stale values; easy to get out of sync | Compute during render | `item-dialog.tsx` mode sync and form reset; `webmcp-status-panel.tsx` "previous prop" state | Standards §5 |
| **Props mirrored into state** | Two sources of truth | Use the prop, or reset with `key` | `wishlist-client.tsx`, `settings-client.tsx` | §5 |
| **Fetch in an effect** | No cache, no dedupe, races, manual loading and error state | TanStack Query | Wishlist list, search results, item-dialog tags, moderation | §5 |
| **Disabled or wrong hook dependencies** | Stale closures; bugs that appear only sometimes | Restructure so the lint rule passes | 6 disables, 10 warnings | `react-hooks/exhaustive-deps` |
| **Index as key** | State sticks to the wrong row after a delete or reorder | A stable id | `item-dialog.tsx` photo list (deletable) and 7 more | `react/no-array-index-key` |
| **Component created inside a hook or render** | New identity every render, so it remounts and loses state | Define at module level | `use-marquee-selection.ts` returns `MarqueeOverlay` from `useCallback` | Review |
| **Timer without cleanup** | Sets state after unmount; overlapping timers | A hook that clears on unmount | "saved" flash `setTimeout` in 6 files | `useSavedFlash` |
| **Unneeded `"use client"`** | Ships JavaScript that could stay on the server | Server component by default | 6 files with no state, handlers or browser APIs | Review |
| **Unlabelled form control** | Screen readers cannot name the field; clicking the label does nothing | `htmlFor` + `id` | 44 of 75 `<Label>` | `jsx-a11y/label-has-associated-control` |

## 7. Tests

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Source-text assertion** – read a file, assert it contains a string | Passes while behaviour is broken; fails on any harmless rename or split | Render or call the code and assert on the result | 14 tests, e.g. `dashboard-client.test.ts`, `lib/sharing/presentation/presentation.test.ts` | Standards §9 |
| **Copy-pasted mocks** | A change to the mocked module means editing dozens of tests | Shared mock helpers | 51 route tests each mock `@/lib/supabase/server` | `lib/testing/route-mocks.ts` |
| **Test helper in production code** | Ships test code; confuses readers and dead-code tools | `testing/` folder | 4 files in `lib/data/rpc/neo4j` (953 lines) | Standards §4 |
| **Mocking the framework** | Tests the mock, not the code | Test through the real library | `use-agent-suggestions.test.ts` replaces `react` | §9 |
| **Untested route** | No safety net for a refactor | At least success and main failure | `images/search`, three moderation routes, `auth/password/*` | Review |

## 8. Configuration and hygiene

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Dead code** | Read, maintained and refactored for nothing | Delete it; git remembers | 2 unused components, root `bones/`, unused selection path in `item-grid.tsx`, about 40 unused exports | `knip` |
| **Unused dependency** | Install time, audit noise, false signals about the stack | Remove | `zustand`, `@dnd-kit/sortable`, `@tailwindcss/postcss` | `knip` |
| **No formatter** | Style drift and review noise | Prettier in a pre-commit hook and CI | Whole repo | Prettier |
| **Dead config** | Readers trust the wrong file | Delete | `.eslintrc.json` beside the flat config | — |
| **Platform-specific script** | Half the team cannot run it | Node or shell that runs everywhere | `test:db:native` (PowerShell); `bench/sql/apply.ts` parses that `.ps1` for migration order | Review |
| **Gate that does not gate** | "check passed" means less than it says | The check command runs every check | `npm run check` ran tests only | `check` script |
| **Stale docs** | Worse than none: they mislead | Update docs in the PR that changes the behaviour | `architecture.md` and `testing.md` did not mention Neo4j or `lib/data` | PR template |
| **Debug route in production** | Unintended public surface | Gate by environment | `/boneyard-preview` | Review |

## 9. Design system

| Smell | Why it hurts | Prefer | Where (at audit) | Prevented by |
|---|---|---|---|---|
| **Hardcoded colour on a themed route** | Ignores the user's theme; may be unreadable on it | A named token | `text-green-600`, `text-amber-600`, `text-amber-700`, `border-amber-200`, `text-green-700` in 4 files | DESIGN.md QA checklist; review |
| **Hand-built surface** | Ignores the hard-outline style | A `components/ui` primitive or `sk-*` class | See DESIGN.md | DESIGN.md |

## References

The names and groupings follow Martin Fowler's *Refactoring* (bloaters, duplication, couplers), the React documentation's "You Might Not Need an Effect", and the typescript-eslint and eslint-plugin-jsx-a11y rule sets. Where this repo's rule is stricter or looser than those, the standards doc is what applies here.
