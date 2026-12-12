---
name: lean-tests
description:
  Write, review, and trim Thaddeus tests so the suite stays small and fast in CI
  while every security, tenant isolation, and durability contract stays covered.
  Use when adding tests, reviewing a test-heavy PR, or cutting slow or redundant
  tests. To exercise a runtime change by hand through the real CLI, use
  verify-thaddeus instead.
---

# Lean tests

A test earns its place by failing when a contract breaks. Every other test costs
CI time on each push. This skill covers the automated suite. `verify-thaddeus`
covers the manual run through the compiled CLI that
[section 9 of the architecture contract](../../../docs/agent-first-architecture.md#9-verification-standard)
requires.

## Core rule

Test each observable contract once, at the lowest layer that owns it.

- **Pick the owning layer.** A parser or signature rule belongs to its package,
  such as `packages/log` or `packages/authority`. An HTTP refusal belongs to
  `packages/server`. `packages/cli` tests cover flags, exit codes, and output.
  `ee/hub` tests cover sessions, tenants, Durable Object storage, and the
  browser.
- **Prove the wiring above it.** A higher layer makes one call that shows it
  reaches the rule. The rule's edge cases stay in the owning layer.
- **Loop over refusals.** Cases that differ only by input go in one table and
  one loop. Push each failing label into an array and assert the array is empty,
  so one run names every broken case. `ee/hub/test/conformance.test.ts` does
  this for every API route.
- **Walk a lifecycle.** Steps that build on each other go in one test on one
  fixture, such as create, grant, use, revoke, retry.
  `packages/server/test/review.test.ts` builds one `fixture()` per scenario.
- **Share a suite across implementations.**
  `packages/persist/test/conformance.ts` runs one set of cases against every
  backend.
- **Name the contract.** The test title states what holds, with the Linear ID
  when there is one, so a failure reads as a broken promise.

## Never cut these

Each invariant below keeps at least one test at its owning layer. Trimming may
merge these tests into a table or a lifecycle. It never drops the assertion.

- **AuthN, AuthZ, and indistinguishable 404s.** An unauthenticated call
  gets 401. Forbidden, missing, foreign org, and unknown repo all return the
  same 404 body, compared against one `NOT_FOUND` constant. Scope and path-grant
  boundaries hold. A caller cannot widen its own grant. A revoked token,
  session, or grant stays dead after reissue attempts, restart, and eviction.
- **Tenant and key isolation.** Another tenant's request fails and changes
  nothing. Foreign-org keys stay unknown. Storage holds no plaintext, seeds, or
  unwrapped keys. Errors and pages carry no tenant IDs, KMS IDs, or SQL
  parameters.
- **Cryptographic and content integrity.** The code rejects forged signatures,
  tampered content hashes, head rollback and forks, and replayed nonces. A
  tampered claim shows as unverified. See `packages/log/test/head.test.ts` and
  `packages/client/test/head-security.test.ts`.
- **Concurrency, CAS, and idempotency.** A stale write returns 409. A blind
  write returns 428. An idempotent retry returns the first result, and reusing
  its attempt ID for different content conflicts. See
  `packages/server/test/write-heads.test.ts`.
- **Durability.** Policy, revocations, rate limits, storage, and lazy indexes
  survive a process restart and a Durable Object eviction. See
  `ee/hub/test/durable-backend.test.ts` and `ee/hub/test/browse-rename.test.ts`.
- **Resource and DoS bounds.** Body, batch, and page limits refuse the request.
  Oversized content is skipped without a read into memory. Metering limits stay
  hidden from forged or removed callers.
- **CI-wired anchors.** A workflow or task names these paths, so they keep their
  location and their coverage:
  - `packages/cli/test/version.test.ts` is the whole of `root:version-test`.
  - `packages/persist/test/s3.test.ts` runs against MinIO in CI, where
    `THADDEUS_TEST_S3_REQUIRED=1` turns a missing store into a failure.
  - `packages/cli/test/triage.test.ts` checks the bundled playbook against
    `.github/triage/PLAYBOOK.md` byte for byte.
  - `examples/cli/test/` runs as `CI= moon run example-cli:test`.

## Harness and speed rules

### `ee/hub`

Each stage boots `alchemy dev` and Postgres, so stage count sets the job time.

- Start one `startDev()` or `startProd()` per file in `beforeAll` and stop it in
  `afterAll`. `startProd()` builds `dist/` once per process. Only start a second
  stage when a test requires an incompatible environment such as `hooks: false`
  to verify production hook disablement (as in `ee/hub/test/auth-orgs.test.ts`).
- Launch one `chromium.launch()` per file and open a page per test.
- Call `dev.restart()` at most once, after the file's primary stage tests.
  Earlier tests write the state and keep handles in file-level variables. The
  restart test asserts them after the restart, as
  `ee/hub/test/tenant-trusted.test.ts` does. Use `evict()` from
  `test/support/trusted.ts` for eviction checks before that.
- Pass `keepalive: false` on every intentional 413 or 400 probe. Under
  `alchemy dev`, a POST whose body the route never reads breaks the keep-alive
  connection, and the next request fails with `ECONNRESET`.
- Set timeouts on purpose. Bun's default is 5 seconds, so a file that waits on
  the stage calls `setDefaultTimeout` and gives `beforeAll` and `afterAll` their
  own limits.
- Keep the file count fit for six shards. CI runs
  `moon run hub:test -- --shard=N/6`, and Bun deals test files across the six
  jobs in turn. Add a test to an existing file first. A new file that boots a
  stage adds a full boot to one shard, so it needs a contract no existing stage
  can host. Keep at least six files so every shard has work.

### `packages/cli`

Compile the standalone binary at most once per suite, in `beforeAll`, as
`packages/cli/test/compile.test.ts` does. Every other CLI test runs from `src/`,
in process or through `bun` on the source entry.

### Every project

- Give each exported test helper an explicit return type and explicit property
  types. Each `packages/*/tsconfig.json` sets `isolatedDeclarations` and
  includes `test/**/*.ts`, so `tsgo --noEmit` rejects an inferred export.
  `packages/server/test/helpers.ts` shows the form.
- Put slow real-process bench tests in `bench/test-slow`. CI runs `bench/test`
  only.
- Run the baseline, then the typecheck and tests for each project you touched:

```bash
export AGENT=1
moon run root:format root:lint
moonx <project>:typecheck
moonx <project>:test
```

## Cut or refuse in review

- **Constant mirrors.** The test restates a literal from the source and passes
  as long as both copies match.
- **Shape tests TypeScript already runs.** The assertion checks a field's
  presence or type that `tsgo` checks at compile time.
- **Cross-layer copies.** The same parser rule appears in unit, server, CLI, and
  hub tests. Keep the owning layer's cases and one wiring call above it.
- **Per-field micro-tests.** Each test rebuilds the fixture to assert one field.
  Merge them into the lifecycle that produces the object.
- **A stage for a handful of assertions.** A new file boots its own `startDev`,
  `startProd`, or Chromium for one to three assertions. Move them into the file
  that owns that stage.

## Pre-PR checklist

1. Every new test fails when you break the contract it names. You saw it fail.
2. No rule has cases in two layers. Higher layers hold one wiring call each.
3. Each refusal family is one table, and each failure names its case.
4. In `ee/hub`, the PR adds no stage boot, no Chromium launch, and no second
   `dev.restart()` to any file, or the description says why it must.
5. Every invariant under "Never cut these" that the change touches still has its
   assertion. For a trim, name the surviving test for each deleted one.
6. Audit the PR when added test lines exceed added lines elsewhere. Read each
   test file against the cut list before you ask for review.

```bash
git diff --numstat origin/main...HEAD | awk '
  { if ($3 ~ /(^|\/)test(-slow)?\//) t += $1; else o += $1 }
  END { print "test +" t + 0, "other +" o + 0 }'
```
