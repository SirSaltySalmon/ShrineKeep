# Summary

- [ ] What changed
- [ ] Why this change exists

## Risk and impact

- Risk level: low / medium / high
- Impacted areas:
  - [ ] Dashboard UX
  - [ ] API routes
  - [ ] Billing/subscription
  - [ ] Auth/security
  - [ ] Data model/migrations
  - [ ] Data backend (Supabase / Neo4j parity)

## Test evidence

- [ ] `npm run check` passed (format check, lint, typecheck, unit tests)
- [ ] `npm run test:graph` passed, or left to the CI `graph` job (if `lib/data`, `lib/graph` or a graph-backed route changed)
- [ ] Added or updated tests
- [ ] Manual verification completed (if needed)

## Standards

- [ ] Follows `docs/coding-standards.md`; any exception is explained above
- [ ] No new entries from `docs/code-smells.md` introduced

## Performance checklist

- [ ] No obvious extra round-trips added to hot paths
- [ ] No unbounded loops/queries introduced
- [ ] Loading states and error states verified

## Docs checklist

- [ ] README updated (if user-facing behavior changed)
- [ ] `docs/architecture.md` updated (if boundaries/flows changed)
- [ ] `docs/testing.md` updated (if test strategy changed)
- [ ] `docs/coding-standards.md` updated (if a rule changed)
- [ ] `docs/code-smells.md` updated (if a new smell was found or one was removed)
