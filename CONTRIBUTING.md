# Contributing to ShrineKeep

## Setup

1. Install Node 22 (`nvm install 22 && nvm use 22`). CI uses Node 22.
2. `npm ci`
3. `cp .env.local.example .env.local` and fill in at least the Supabase values.
4. `npm run dev`

Full setup, including Supabase, the optional Neo4j backend and the local Docker stack for graph tests, is in [SETUP.md](SETUP.md).

## Before you write code

- [docs/coding-standards.md](docs/coding-standards.md): the rules new code follows. Read it first.
- [docs/code-smells.md](docs/code-smells.md): patterns to avoid, and why.
- [docs/architecture.md](docs/architecture.md): how the code is laid out and how requests flow.
- [docs/DESIGN.md](docs/DESIGN.md): the design system. Read it before any UI change.
- [docs/testing.md](docs/testing.md): test suites and how to run them.

## Branches and pull requests

1. Branch from `main` (or from the integration branch you were asked to target). Use a short descriptive name, for example `fix/wishlist-token` or `refactor/settings-tabs`.
2. Keep each PR to one purpose. A refactor PR changes structure, not behaviour; list any intended behaviour change in the description.
3. Run the gate locally:

   ```bash
   npm run check
   ```

   It runs the unit and route tests today; the refactor is extending it to format check, lint, typecheck and unit tests (see [docs/refactor-backlog.md](docs/refactor-backlog.md)). Until that lands, also run `npm run lint` and `npm run typecheck`.
4. If you touched `lib/data`, `lib/graph` or a graph-backed route, run `npm run test:graph` against the local stack, or rely on the CI `graph` job.
5. Open the PR and fill in the template. CI runs `typecheck`, `lint`, `unit` and `graph`; all four must pass.
6. Update `docs/architecture.md` when a boundary or flow changes, and `docs/coding-standards.md` when a rule changes, in the same PR.

## Reviews

Name a problem by its entry in [docs/code-smells.md](docs/code-smells.md) instead of re-arguing it. If a standard blocks something reasonable, change the standard in the same PR and say why.
