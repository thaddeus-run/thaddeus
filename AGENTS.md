# Thaddeus Monorepo

## Agent Environment

Set `AGENT=1` at the start of every terminal session so Bun's test runner emits
AI-friendly output:

```bash
export AGENT=1
```

Most local moon tasks (formatters, cleaners) are configured with
`runInCI: 'always'` so they keep working in CI-marked shells like agent
harnesses. Tasks connected to the build graph (dev servers, prod serves) stay
CI-skipped — run those with a `CI=` prefix, e.g. `CI= moonx docs:dev`.

## Toolchain

- Tool versions (bun, node, moon, gh) are pinned in `.prototools` and managed by
  [proto](https://moonrepo.dev/docs/proto); run `proto use` if a tool is missing
  or a pin changed. Never install toolchain versions globally; bump pins only in
  `.prototools`.
- [moon](https://moonrepo.dev/docs) is the task runner; `package.json` scripts
  are npm lifecycle hooks only.

## Core Rules

- Use `bun` for commands and dependency work. Do not use `npm`, `pnpm`, `npx`,
  or similar tools unless there is a specific reason.
- Dependencies use Bun's root `workspaces.catalog`. Never add dependency
  versions directly to package-level `package.json` files unless a published
  package intentionally needs its own range.
- Run tasks through moon: `moon run <project>:<task>` (or the `moonx` shorthand)
  works from anywhere in the repo. `moonx <project>:<task> -- args` forwards
  arguments. Discover tasks with `moon tasks <project>`.
- Preserve trailing newlines at the end of files.
- Setup steps for a fresh clone live in `CONTRIBUTING.md`.
- Commit messages follow Conventional Commits 1.0.0
  (https://www.conventionalcommits.org/en/v1.0.0/).

## Naming

- **Thaddeus** is the product (and the company). The working name "Strata" is
  retired.
- Packages live under the `@thaddeus.run/*` npm scope with neutral,
  product-agnostic names (e.g. `store`, `identity`, `theme`) — so a future
  product rename never forces a package rename.

## Skills

Domain-specific context and conventions live in `.agents/skills/`. Before
starting any task:

1. List `.agents/skills/*/SKILL.md`
2. Read only each skill's frontmatter description to identify relevant skills
3. Read only the full `SKILL.md` files relevant to your task

Do not load skills that are not relevant to the task.

Project skills:

- `contribution-triage` moderates PRs against `CONTRIBUTING.md`: it closes
  ineligible ones and labels eligible ones `triage:eligible`.
- `lean-tests` keeps the test suite small and fast by testing each contract once
  at the layer that owns it, without dropping security, isolation, or durability
  coverage.
- `verify-thaddeus` exercises a CLI, server or client change through the real
  CLI against an isolated local server.

`.claude/skills` is a symlink to `.agents/skills`, so Claude Code and Codex read
the same files. Keep skills in `.agents/skills/`.

## Agent Artifacts

Write agent-only planning and scratch artifacts under `.agents/ignore/` by
default. `.agents/ignore/` is gitignored. Do not put source files, tests, or
committed documentation there.

## Verification Baseline

After code changes, verification is not complete until you have run these from
anywhere in the repo:

```bash
moon run root:format root:lint
```

Also run the affected typecheck and focused tests for the changed area, e.g.
`moonx <project>:typecheck` and `moonx <project>:test`. For docs-only or
AGENTS/skill-only changes, formatting and linting are sufficient unless the edit
touches executable code or package config.

## Pull requests

- Title: a Conventional Commits title in plain language, such as
  `fix(cli): report a clear error when the server is unreachable`.
- Body: the problem in a sentence or two, then the change, then the verification
  you observed. Record what you saw, not what should happen (see
  [section 9 of the architecture contract](docs/agent-first-architecture.md#9-verification-standard)).
- Follow `.github/pull_request_template.md`, including `Closes #N` for the
  GitHub issue and the Linear ID if there is one.
- End with the model and harness that did the work.

## Code Readability

- When adding non-trivial helpers, prefer a short comment directly above the
  function explaining what the helper does and why it exists.
- Write comments for readers new to the codepath.
- Prefer function-level comments over many inline comments. Use inline comments
  only when a specific step is still non-obvious.
- Keep comments concrete and behavior-focused.
