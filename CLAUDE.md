## gstack

Use the `/browse` skill from gstack for all web browsing tasks. **Never** use `mcp__claude-in-chrome__*` tools — they are slow and unreliable.

Available gstack skills:

- `/office-hours` — product ideas, brainstorming, "is this worth building"
- `/plan-ceo-review` — scope, strategy, ambition review
- `/plan-eng-review` — architecture and engineering review
- `/plan-design-review` — design review of a plan
- `/design-consultation` — design system, brand, visual identity
- `/design-shotgun` — rapid design variants
- `/design-html` — generate HTML/CSS designs
- `/review` — code review, pre-landing diff review
- `/ship` — ship, deploy, push, create a PR
- `/land-and-deploy` — land and deploy a change
- `/canary` — canary deploy
- `/benchmark` — performance benchmarking
- `/browse` — headless browser QA, web browsing, site testing
- `/connect-chrome` — connect to headed Chrome
- `/qa` — full QA testing of a site or feature
- `/qa-only` — QA without shipping
- `/design-review` — visual audit and design polish of a live site
- `/setup-browser-cookies` — configure browser cookies for testing
- `/setup-deploy` — configure deployment settings
- `/retro` — weekly retro, what did we ship
- `/investigate` — bugs, errors, broken behavior
- `/document-release` — update docs after shipping
- `/codex` — second opinion, adversarial code review
- `/cso` — chief security officer review
- `/autoplan` — run all reviews automatically
- `/careful` — safety/careful mode
- `/freeze` — restrict edits to a directory
- `/guard` — guard mode
- `/unfreeze` — lift freeze restrictions
- `/gstack-upgrade` — upgrade gstack
- `/learn` — log and retrieve project learnings

## Skill routing

When the user's request matches an available skill, ALWAYS invoke it using the Skill
tool as your FIRST action. Do NOT answer directly, do NOT use other tools first.
The skill has specialized workflows that produce better results than ad-hoc answers.

Key routing rules:
- Product ideas, "is this worth building", brainstorming → invoke office-hours
- Bugs, errors, "why is this broken", 500 errors → invoke investigate
- Ship, deploy, push, create PR → invoke ship
- QA, test the site, find bugs → invoke qa
- Code review, check my diff → invoke review
- Update docs after shipping → invoke document-release
- Weekly retro → invoke retro
- Design system, brand → invoke design-consultation
- Visual audit, design polish → invoke design-review
- Architecture review → invoke plan-eng-review
- Save progress, checkpoint, resume → invoke checkpoint
- Code quality, health check → invoke health

## Design System
Always read `docs/DESIGN.md` before making any visual or UI decisions.
All font choices, colors, spacing, and aesthetic direction are defined there.
The in-app look is user-themed: use named tokens (`bg-background`, `hsl(var(--value-color))`, etc.), never hardcoded hex or Tailwind palette colors on themed routes.
Do not deviate without explicit user approval.
In QA mode, flag any code that doesn't match `docs/DESIGN.md`.

## Coding standards
Read `docs/coding-standards.md` before writing or changing code; it sets the layers, route shape, client patterns, types, naming and test rules.
In code review, check the diff against `docs/code-smells.md` and name the smell by its entry instead of re-arguing it.
`docs/architecture.md` describes how the code is laid out today; `docs/testing.md` lists the test suites and how to run them.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
