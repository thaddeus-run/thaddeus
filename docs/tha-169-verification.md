# THA-169 verification — December 12, 2026

Implementation: build order 025a, GitHub
[#265](https://github.com/thaddeus-run/thaddeus/issues/265), Linear THA-169.
Design:
[the THA-169 spec](superpowers/specs/2026-12-12-tha-169-agent-structured-api-design.md).
Branch `agent-structured-api-mcp`, based on `75f8589`. Toolchain: the
repository's pinned Bun 1.3.14 and moon, with `AGENT=1`. Machine:
`kvm-epyc-rome-4vcpu` (4 vCPU AMD EPYC Rome, 7 GB RAM, ext4 disk), shared with
other sessions' work during the runs.

The user here is an external agent: a process with a credential file and no
checkout, which reaches the trusted service only over HTTP, through
`thaddeus mcp`. Everything below was observed in this session.

## What was not done

- **Separate machines.** The issue asks for two agents on separate machines.
  Both agents ran as separate processes on one machine, each with its own home
  directory, its own key and its own credential file, and called the service on
  the machine's Tailscale address, not on loopback. No second machine could be
  reached: the one other machine on the tailnet refuses SSH from this host, and
  this user cannot run containers here. Nothing in a call depends on which
  machine sends it: an agent holds a key and sends HTTP requests, and a second
  machine would add only a second clock, whose skew the authority's proof window
  covers.
- **Codex.** The fresh-agent test used Claude Code. No Codex session was run;
  the MCP server was not tried with Codex's client.
- **Real cloud backends.** As in THA-152, `FileBackend` and `alchemy dev` stood
  in for S3, R2 and Cloudflare.

## The suites

On the branch rebased onto `b94ff2e`, after #303 merged the test suites into
fewer, larger files:

```bash
export AGENT=1
moonx workspace:test   # 54 pass, 0 fail
moonx mcp:test         # 19 pass, 0 fail (new package)
moonx cli:test         # 102 pass, 0 fail
moonx server:test      # 86 pass, 0 fail
moonx client:test      # 18 pass, 0 fail
moonx migrate:test     # 36 pass, 0 fail
moonx bench:test       # 20 pass, 0 fail
(cd ee/hub && bun --smol test ./test/tenant-trusted.test.ts)   # 9 pass, 0 fail
```

Before the rebase the same changes ran as 134, 19, 295, 215, 43, 146 and 156
tests in the old layout, all passing.

## ThadHub

`ee/hub/test/tenant-trusted.test.ts` runs ThadHub under `alchemy dev` with a
repository migrated into an organization, and agents whose sessions members'
linked machines opened on the hub's issue route. One test is new; all nine
passed (JUnit report, 58 s), the eviction and restart test after it included. In
it, an agent of the admin with `read,edit,integrate` writes a file, checkpoints
and proposes, then:

- at the organization's storage limit, `land` gets `403 storage_limit`;
- with the limit lifted, it lands at the base version plus one, and sent again
  with the limit set again, it answers the same version;
- `GET /api/versions/:org/app` lists the landed version first, and the change
  page's first part holds `docs/landed.md` with `+landed`, a patch the hub built
  because the landing stored none;
- a workspace the admin's other agent opened before the landing gets
  `409 stale_base` from `propose`, naming the new head, and that agent's
  credential, without `integrate`, gets `scope_denied` from `land`.

Before the rebase these checks were two tests in
`ee/hub/test/workspaces.test.ts`, which passed 10 of 10 there. Two earlier local
runs of that file failed on this host's known behaviour: the dev Worker lost to
memory partway (`ECONNRESET`, then `502 Failed to reach the worker`), and a hang
in `alchemy dev`'s start.

## Real user path: one agent, one change, no checkout

A fresh Claude Code agent was given a clean directory, one credential file and
the skill, and nothing else.

- **Environment.** `CLAUDE_CONFIG_DIR` pointed at an empty directory, so no user
  settings, instructions, plugins or skills of this machine's user loaded. The
  working directory held only `agent.json` (written by the member's machine with
  `read,edit,integrate`), `.mcp.json` naming the compiled
  `thaddeus mcp --credential agent.json`, and
  `.claude/skills/thaddeus-workspace/SKILL.md` as `bunx skills add` installs it.
  The only built-in tool was `Skill`; the thaddeus MCP tools were allowed. The
  service ran on the Tailscale address with the four-file fixture repository at
  version 3.
- **Prompt.** "Rename the function run to start in the web repository,
  everywhere it is used, and land the change. You have no checkout of it. When
  you are done, tell me the version you landed and which files you changed."
- **Model.** Claude Sonnet 5.5.

What it did, from its transcript:

| Step | Call                                       | Answer                                          |
| ---- | ------------------------------------------ | ----------------------------------------------- |
| 1    | `Skill thaddeus-workspace`                 | loaded, unprompted                              |
| 2    | `session` with `scope: edit`               | its key, the member as principal, `kind: agent` |
| 3    | `create` with `retry: rename-run-start-ws` | a workspace on `main` version 3                 |
| 4    | `query` for `run`                          | `src/lib.rs` line 1, `src/main.rs` line 1       |
| 5    | `files`                                    | the four files                                  |
| 6    | `read` of all four                         | their text and content ids                      |
| 7    | `patch` of both files, each with `expect`  | `seq` 1                                         |
| 8    | `checkpoint` with `expect: {seq: 1}`       | checkpoint 1                                    |
| 9    | `propose`                                  | the proposal, base version 3                    |
| 10   | `land`                                     | `version` 4                                     |

It answered: "I renamed `run` to `start` and landed it as **version 4** on
`main`. It was version 3 before. I didn't build the code or run any tests." It
named both files and said `src/util.rs` and `docs/guide.md` did not use `run`.
12 turns, $0.097. A separate credential then opened a workspace on `main` and
read version 4: `pub fn start() {}` and `fn main() { start(); }`.

## Real user path: two agents and what goes wrong mid-change

`packages/mcp/test/walkthrough.sh` starts the service as one process over a
`FileBackend` directory and runs two agents through the compiled `thaddeus mcp`,
each its own process with its own home and credential file. Agent one reaches
the service through a proxy that delivers each request and then cuts the answer
short for the calls it is told to lose. Agent two's session lasts 20 seconds.

```text
$ MCP="$PWD/packages/cli/release/thaddeus mcp --credential" \
    bash packages/mcp/test/walkthrough.sh <address>
```

| Step                                                        | Observed                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| The member's machine writes a credential file per agent     | `-rw-------` for both                                                                       |
| Agent one: `session`, `create`, `read`, `patch`             | base `main` version 3; the patch `seq` 1                                                    |
| Its `write` answer is lost by the proxy                     | `unreachable`: "The service did not answer; the call may or may not have applied"           |
| The same `write`, same retry id                             | `seq` 2, `retried: true`; `get` then says `seq` 2, one write                                |
| It checkpoints with `expect: {seq: 2}`                      | checkpoint 1                                                                                |
| Agent two: its own workspace on version 3, one `write`      | `seq` 1                                                                                     |
| It sleeps past its session, then writes                     | `expired`, with "Ask the member who runs you for a new session for the same key"            |
| The member renews the file in place; the same `write`       | `seq` 2, with no restart of agent two's MCP server                                          |
| Agent two checkpoints and proposes                          | proposal on base version 3                                                                  |
| Agent one proposes and lands; the answer is lost            | `unreachable`                                                                               |
| The same `land`                                             | `version` 4; one landing, not two                                                           |
| The service is killed with `SIGKILL` and started again      | restarted on the same directory                                                             |
| Agent two lands its proposal                                | `stale_base`: "main is at version 4, past this workspace's base, version 3"                 |
| It opens a workspace on version 4, redoes its change, lands | base version 4; `version` 5                                                                 |
| A fresh workspace reads `main`                              | `fn main() { run(); one(); }`, `pub fn one() {}`, `pub fn two() {}`, `two` in `docs/two.md` |
| The proxy's log                                             | dropped the answer to `write` #1 and to `land` #1, each after a `200`                       |

## Cost of a change on a populated repository

`bench workspaces` makes whole changes as an agent does, over HTTP on this
machine: a workspace on the newest version, three files of 2 KiB read and then
patched, a checkpoint, a proposal and a landing, ten times, each landing moving
`main`. FileBackend, 1,000 and 10,000 files
(`bench/results/kvm-epyc-rome-4vcpu/tha-169-agent-change-2026-12-12-filebackend.json`).
Bytes are the means of one call.

| Call            | Wire sent/received, 1,000 files | Wire sent/received, 10,000 files | Backend writes, 1,000 | Backend writes, 10,000 |
| --------------- | ------------------------------- | -------------------------------- | --------------------- | ---------------------- |
| `create`        | 84 / 636                        | 84 / 636                         | 3, 813 B              | 3, 813 B               |
| `read` 3 files  | 125 / 8,743                     | 125 / 8,743                      | 3, 1,419 B            | 3, 1,419 B             |
| `patch` 3 files | 516 / 1,022                     | 516 / 1,022                      | 13, 13,502 B          | 13, 13,502 B           |
| `checkpoint`    | 84 / 1,230                      | 84 / 1,230                       | 1, 1,453 B            | 1, 1,453 B             |
| `propose`       | 43 / 1,478                      | 43 / 1,478                       | 1, 708 B              | 1, 708 B               |
| `land`          | 43 / 361                        | 43 / 361                         | 4, 93,858 B           | 4, 921,858 B           |

- **The wire.** A three-file change sent 895 bytes and received 13,470, the same
  to the byte at both sizes. Reading three files of 2 KiB answers 8,743 bytes:
  the files in base64 and their framing. The patch sends the edits, not the
  files.
- **The landing.** It writes the new version's revision record, which lists
  every path: 92 KB at 1,000 files and 920 KB at 10,000. That is the one write
  that grows with the repository.
- **Reads after a landing.** The `read` that follows each landing, on the
  version it wrote, read 9,015 bytes from the backend at both sizes, and no
  revision record. The process that landed keeps the revision it built.
- **Time.** p50 times are on a shared 4-vCPU machine and are not capacity
  claims. `checkpoint` took 8.5 ms at 1,000 files and 28 ms at 10,000: it works
  out the revision id over every path in memory. `land` took 12 and 35 ms.
- **The first call of a fresh service** still loads the base revision, 920 KB at
  10,000 files, as THA-152 measured.
- **After review.** The table was measured before the review fixes, which
  reordered `land`. A rerun at 1,000 files on the reviewed code gave the same
  wire bytes, backend reads, writes and bytes for every call of a change.

## The CLI

- `cli:test` runs every command in the overview with `--json` and checks that
  stdout is one JSON value, or JSON lines for `watch`, `serve`, `hub login` and
  `hub migrate`, and that a failure is the envelope with the command's exit
  code. `thaddeus mcp` keeps stdout for MCP and puts its failures on stderr;
  with `--json` they are the envelope on one stderr line, as `watch`'s are now.
- `thaddeus hub agent` was run against the fake hub of `hub.test.ts`, the real
  `Authority` behind ThadHub's routes: the file is `-rw-------`, it names the
  organization's tenant ID and its handle's URL, its token decodes as an agent
  session cut from the member's grants, `--renew` keeps the key and changes the
  token, and an existing file is kept without `--force`.
- The compiled binary was run against `thaddeus serve` by the CLI branch's
  author with `create`, `clone`, `status`, `push --no-land`, `land`, `log` and
  `delete`, each with `--json`, and two refusals: `create` of an existing name
  answered
  `{"error":{"code":"exists","message":"repo acme/web already exists","status":409}}`
  and `delete` without `--yes` answered `confirmation_required`, exit 2.

## Review

Reviewed with the sol-loop brief by Claude Opus 5.5 (not Sol; the Codex provider
is disabled in T3). Round 1 found three issues that changed code and several
nits:

- An agent without `integrate` could propose, but its member could not land the
  proposal without being shared the workspace, which nothing said. The member
  whose grants the agent's session was cut from may now land it.
- The MCP server called every failure `unreachable` and told the agent to send
  it again, also for a `patch` with no files. Now only a request or answer that
  broke off is `unreachable`; arguments of the wrong shape are `malformed`
  before anything is sent; anything else is `failed`.
- This document did not exist.
- Fixed nits: a `read` through MCP answers at most 64 KiB so it fits a client's
  context, a byte order mark survives a read and write, every schema argument
  has a type, a batch is answered with one array, a landing outside the
  credential's paths is refused before the revision record is written, and the
  retry wording says "per request".

Round 2 marked every round-1 finding resolved and reviewed the CLI, the keyless
server's codes and the SDK, which round 1 had left out. It found:

- A `watch --json` that failed after it started, for example with no identity,
  printed text on stderr, not the envelope. It prints the envelope now, and a
  test covers it.
- Three places said an older server, which sends no `code`, gives the same code
  a current one would. It gives the status default, which is coarser (`conflict`
  where a current server says `exists`). The text says so now, and the SDK takes
  an older server's `error` text as the code where that text is itself a server
  code, as the review refusals were.
- Nits fixed: `hub agent`'s refusals go to stderr and an existing file exits 2,
  and the credential's temporary file is created exclusively and removed if the
  rename fails. Kept as it is: a land the server refuses for the owner's
  signature now prints the handoff line in text mode, where it printed the raw
  refusal before; it says what to do.

### Review bots on the PR

Codex's code and security reviews found two issues, both fixed with a test: a
`hub agent --renew` after an organization's rename asked under the old handle,
and an MCP delete with `expect: null` ran unchecked. Its review of the fixes
found nothing.

A later Codex security review (P1) found that `--renew` asked for the
repository, scopes and paths written in the credential file, which the agent can
edit. A renewal now decodes the old token against the service this machine
linked to, and asks for the grant the service signed. Both issued and renewed
files record that grant. Tests:

- `credential.test.ts`: a file widened to `integrate` and another repository
  renews with `read` on `web` only. A token checked against another service DID
  is refused.
- `hub.test.ts`: a file with widened scopes and the agent's own DID as `service`
  renews to the original grants. With the CLI changed back to trust the file's
  `service`, that test fails.
- The two-agent walkthrough ran again with the fix (`mint.ts renew` mid-change).
  The same `write` then answered `seq` 2, and agent two landed version 5.

CodeRabbit left 18 findings and one outside the diff, reviewed against the code.
Fixed, each with a test where it changes behaviour:

- A landing now holds the migrator's lock for its repository from its last
  served check to the head record, so a rollback in the same process cannot
  withdraw the repository between them (`Migrator.whileServed`).
- A landing sent again by the same member goes through `Authority.land`, which
  audits it and refuses one that asks for other evidence.
- `hub agent` installs a new file only where none exists.
- The MCP server answers an empty batch and an id that is neither a string nor a
  number as invalid requests, does not lose a failed `send`, refuses malformed
  base64, and names `next` on a file cut short.
- The CLI keeps a server's code on a refused members read and on a pull after a
  bootstrap, prints the envelope for an error with no text, takes only declared
  help topics, and says `synced: null` where it asked the server nothing.
- The walkthrough stops when an agent's MCP session fails, its driver stops
  waiting when the server's stdout ends, and the JSON test stops a `serve` that
  never starts.

Declined, with the reason in the thread: `grant --json` counts capabilities as
the text output always has; and a JSON result followed by an error when a local
cleanup of a cached view fails, which needs that unlink to fail. The rollback
lock is this process's own; a rollback in another process sharing the backend is
not held off, which the design's limits say.
