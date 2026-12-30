# Changelog

All notable changes to Thaddeus. Format follows
[Keep a Changelog](https://keepachangelog.com).

## [Unreleased]

### Removed

- The `lazythad` TUI is retired. Releases and nightlies will no longer include
  it.

## [0.1.15-alpha] - 2026-12-26

### Added

- `thaddeus git import` brings local Git branches and their history into a new
  repository. `thaddeus git export` writes published history to a bare Git
  repository and checks the original commit and tree IDs (#332).

- `thaddeus log` filters history by path and date. `thaddeus diff` compares
  branches or signed release tags, and `thaddeus next <tag>` shows the first
  changes after a release (#318).

- `thaddeus portable` moves a repository between stopped local trusted hosts.
  The owner can verify the imported history and named checkpoints on the
  destination. Permissions stay on the source (#327).

- The `thaddeus` skill guides agents through the CLI and ThadHub. Install it
  with `bunx skills add thaddeus-run/thaddeus --skill thaddeus` (#296).

- ThadHub groups repositories by organization and removes links when a member
  loses access (#320). Members can search private repositories for text or an
  exact symbol name within their read grants. Results link to the revision
  searched. Local stages also support public search (#321, #334).

- ThadHub's Workspaces page shows saves, checkpoints and file changes since the
  base or the last save. Inspecting files requires read access to both the
  repository and the workspace (#310).

- A standalone Linux x64 runner module in ThadHub isolates the build, test and
  development workers it launches from the network. CPU and memory limits cover
  each worker and its children (#333).

- On the standalone trusted service, `thaddeus folder pull` downloads selected
  paths and preserves local edits. `thaddeus folder checkpoint` saves edits to
  those paths and names the whole workspace (#329).

- `WorkspaceClient.autosave` keeps pending edits locally, sends them in order
  and flushes them before a checkpoint (#306). After a disconnect, clients of
  the standalone service can resume synchronization from the last journal entry
  they acknowledged (#328).

- On the standalone trusted service, a workspace stays on its base until the
  owner requests an update (#324). The service merges compatible edits. If it
  pauses, `thaddeus conflicts` shows the base, workspace and incoming versions
  so the owner can resolve the remaining conflicts (#326).

- With the standalone trusted service, `thaddeus bisect` runs a local test
  against one checkpoint or accepted version at a time. `thaddeus revert` stages
  the inverse of an accepted change in the workspace for review (#330).

- The workspace service indexes history and symbols and lets hosts subscribe to
  query results (#313). Clients can query history, patches, declarations,
  callers and references without a checkout (#316). `semantic-diff` shows which
  symbols changed between checkpoints and which calls or references they affect
  directly (#317).

- On a service with the workspace analyzer, agents can rename symbols and edit
  functions in the same transaction as file changes (#314).
  `thaddeus hub agent --symbols` restricts access to selected declarations by
  stable ID within the allowed paths (#315).

- `@thaddeus.run/authority` can verify a signed build or test result against the
  exact checkpoint, command, environment, runner and attempt (#322).

- The trusted service builds a symbol graph for each remote workspace from its
  journal (build order 029, THA-36). `@thaddeus.run/graph/typescript` analyzes
  TypeScript and JavaScript with the TypeScript compiler: definitions,
  references, calls and imports across files, with each answer bound to the
  journal entry, content revision and analyzer version it describes. After a
  save the service works out references again only for the changed files and the
  files that import them. Every symbol gets a stable id that survives edits and
  restarts and is the same for every reader; a rename by hand ends one id and
  starts another, and a half-typed save keeps its file's ids, marked unverified.
  Files that do not parse, generated and excluded files, and code that cannot be
  resolved statically are reported, never guessed. ThadHub's workspace inspector
  shows the graph and how fresh it is on local stages. A deployed hub loads the
  analyzer only for private repository search. The
  [design note](docs/superpowers/specs/2026-12-13-tha-36-incremental-semantic-model-design.md)
  has the decisions, and
  [docs/tha-36-verification.md](docs/tha-36-verification.md) what was observed.

- An external agent can make a whole change through structured calls, with no
  checkout and nothing to push: open a workspace, read, edit, checkpoint,
  propose and land (build order 025a, THA-169). The workspace API gains
  `checkpoint`, which names a workspace's exact content on the service and
  stores only the changed paths; `checkpoints`; `propose`, which fixes the
  candidate a landing puts on the base's view and is refused as `stale_base`
  when that view has moved on; and `land`, which needs `integrate` and goes
  through the authority's compare-and-swap with the proposal's id as the
  attempt, so a landing sent again after a lost answer never lands twice. A new
  package, `@thaddeus.run/mcp`, is a Model Context Protocol server over stdio
  with one tool per workspace call under the same name, run as
  `thaddeus mcp --credential <file>`. `thaddeus hub agent <org>/<repo>` writes
  the one credential file an agent needs (its own key and a session a member
  opened for it), and `--renew` replaces the token in place, so an agent whose
  session expired goes on in the same workspaces. `bench workspaces` now
  measures whole changes. The [agent guide](docs/agent-guide.md) and the
  `thaddeus-workspace` skill say how to set an agent up and how it recovers from
  each refusal. The
  [design](docs/superpowers/specs/2026-12-12-tha-169-agent-structured-api-design.md)
  has the contract and the decisions, and
  [docs/tha-169-verification.md](docs/tha-169-verification.md) what was
  observed.

- Every `thaddeus` command takes `--json` and prints one documented shape, and a
  failure prints `{"error": {"code", "message"}}` with a stable code
  ([docs/cli-json.md](docs/cli-json.md)). The keyless server gives every refusal
  a `code` beside its message, and `@thaddeus.run/client` throws `ServerRefusal`
  with it.

- An external agent can open a remote workspace on a repository in the trusted
  service and read and edit it through signed calls, with no checkout (THA-152).
  The new `@thaddeus.run/workspace` package has the service (`Workspaces`), an
  HTTP handler (`createWorkspaceHandler`) and a signing client
  (`WorkspaceClient`). A workspace points at one version of a migrated
  repository's view and stores only the paths it changed; everything else is
  read from the base's sealed files, which every workspace on that base shares.
  Opening one reads a head record and writes three small records, whatever the
  repository holds. The calls are `create`, `list`, `get`, `files`, `changes`,
  `read`, `write`, `patch`, `query`, `members`, `share` and `session`, each with
  a fixed bound: a write carries and a read answers at most 8 MiB, listings come
  a page at a time, and `patch` applies exact text replacements on the service
  so only the change travels. Each change commits as one journal entry created
  with an atomic create and carries a retry id, so a request sent again after a
  lost answer commits nothing twice. An edit can name the content it expects a
  path to hold and is refused as `stale_write` with what the path holds now. The
  key that creates a workspace owns it, and no other key reaches it until the
  owner shares it with `read`, `edit` or both over the paths it names; a shared
  workspace refuses a write that names no expectation. Every refusal has a
  stable code and, over HTTP, a status and `details`. `openSession` and
  `closeSession` issue and revoke the agent session a member opens for an agent
  key. `bench workspaces` measures each call over HTTP at several repository
  sizes, warm and as the first call of a fresh service. The
  [design](docs/superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
  has the contract and its limits, and
  [docs/tha-152-verification.md](docs/tha-152-verification.md) what was
  observed.

- ThadHub serves remote workspaces to external agents. The workspace calls are
  under `POST /api/trusted/:org/:repo/workspaces/…`, signed as the migration
  steps are, and `POST /api/trusted/:org/revoke` ends a session that
  `/api/trusted/:org/issue` opened. An agent's key need not be linked to a user:
  its requests count in route group `machine` for the user behind the member key
  that opened its session, against the organization's and that user's transfer
  limits. The calls that store something are refused at the organization's
  storage limit, after the tenant object has authorized them, and reads go on at
  the limit. `GET /api/workspaces/:org/:repo` answers every workspace of a
  repository to the organization's admins as JSON: its name, base version, owner
  key and the member key behind it, when it was made and last written, its
  sequence, changed-path count and how many keys it is shared with, and no path
  or content.

- Several trusted-service processes can share one backend whose conditional
  writes are `shared`, such as an S3 prefix (THA-68). Before, an `Authority`
  cached its tenants' policy, revocations, heads and vetoes when it opened, so a
  second process kept accepting a credential the first had revoked, ignored its
  vetoes and refused members it had just added, until it restarted. Revocations
  and vetoes are now logs written with atomic creates, like policy versions and
  head records, and every decision reads its tenant's logs forward first: two
  reads when nothing changed. A landing reads the gates again after signing and
  starts over if one moved, so only its reservation and record follow its last
  read; its audit entry names the gate positions it decided under. In one
  process, landings on different views no longer wait for each other, and
  revocations and policy changes still wait for landings called before them.
  New: `Authority.recheck` and `refresh`, which key custody and the migrator now
  use; an `attempt` on `veto` that makes a retry return the same veto; a policy
  change retried after a lost answer gets its version back; and `clockSkewMs`,
  which makes a DID revocation reach past its own clock so a process whose clock
  runs ahead cannot issue a credential that slips past it. `bench coordination`
  runs several processes against one backend with gate changes, lost answers and
  a killed process, and checks the history they leave. The
  [design](docs/superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md)
  defines when each mutation takes effect and is acknowledged, and
  [docs/tha-68-verification.md](docs/tha-68-verification.md) records what was
  observed. `thaddeus serve` still runs one server per store.

- `thaddeus serve` refuses to start beside another running server on the same
  data directory or bucket prefix, so scaling to a second replica can no longer
  overwrite view updates silently (THA-69). Each server keeps a node record
  under `server/node/` and rewrites it every 2 s with a conditional write. A
  starting server watches every other record for five of its heartbeats and
  exits 1 with `error: another thaddeus server is running on this store` if one
  changes. A record that stays unchanged belongs to a server that stopped
  without cleaning up, or one whose heartbeats cannot reach the store, and the
  new server replaces it with a tombstone. One left by a crashed process on the
  same machine and pid namespace is replaced without waiting. A server whose
  record another one replaced starts no new write and exits 1 once a heartbeat
  reaches the store; writes it had already started can still land. `serve` now
  also stops cleanly on SIGTERM and deletes its record. `guardNode` and
  `topologyVerdict` in `@thaddeus.run/server` hold the rule: more than one
  server needs both the server's own write ordering and the backend's
  conditional writes to be `shared`, and the server's is `process`.
  [docs/node-guard.md](docs/node-guard.md) is the contract, and
  [docs/tha-69-verification.md](docs/tha-69-verification.md) what was observed.

- One node can fetch each immutable object from its backend once and serve it to
  every workspace, agent and credential after that (THA-70). The new
  `@thaddeus.run/cache` package has `ObjectCache`, a read-through cache that
  keeps only bytes its verifier binds to the name, so heads, policies and other
  mutable records are refused and never cached. Concurrent callers for one name
  share one fetch. Entries live in memory and in an optional directory, each
  within a byte budget, least recently used out first. Every disk entry is
  sealed under a cache key and bound to its name; one that is cut short, rotted,
  moved or sealed under another key is deleted and fetched again, and `open`
  deletes what a killed process left half written. `DerivedCache` keeps results
  computed from immutable inputs, keyed by their content addresses, a partition
  and the deriver's version. `Migrator` in `@thaddeus.run/migrate` takes a
  `contentCache` and reads sealed content and revisions through it on reads that
  serve a caller, after the authorization check and before key custody opens
  them; `verifyTrustedObject` is the verifier. Verification steps still read the
  backend. `bench cache` measures origin traffic and latency with no cache, a
  cold cache, a warm memory tier and a warm disk tier. The
  [design](docs/superpowers/specs/2026-12-09-tha-70-shared-object-caches-design.md)
  has the contract, and
  [docs/tha-70-verification.md](docs/tha-70-verification.md) what was observed.

- The trusted service can land on shared history under contention without an
  owner online (THA-67). `Authority.land` in `@thaddeus.run/authority` lands a
  candidate under an `integrate` credential only if the view's head is still the
  base the candidate names, so of two landings from one base exactly one wins
  and the other gets `stale_head`. Each landing carries an `attempt` identifier.
  A retry after a lost answer, or in a new process after one was killed
  mid-landing, gets the landed record back. An attempt never lands twice among
  writers whose backend makes conditional writes atomic between them: one
  process on `FileBackend`, any number on a `shared` backend.
  `Authority.approve` and `recordCheck` record approvals and check results for
  one exact candidate (view, base, revision and changed paths) under the current
  policy version. A landing that cites one recorded for anything else gets
  `stale_evidence`, so a moved base or a policy change means recording it again.
  A tenant policy's new `landing` rules set how many approvals and which passing
  checks a view needs. `Authority.veto` records a standing veto that refuses
  landings over a reviewer's paths until they withdraw it or lose their review
  authority. `advance` passes the same rules and vetoes; it cites no evidence,
  so a view whose rule asks for approvals or checks refuses it, and those views
  need `land`. Landings write head record format 2, which signs the attempt and
  the cited evidence; `advance` still writes format 1, and format 1 records
  verify exactly as before. The
  [design](docs/superpowers/specs/2026-12-09-tha-67-shared-head-advancement-design.md)
  has the protocol and its limits, and
  [docs/tha-67-verification.md](docs/tha-67-verification.md) what was observed.

- Storage backends can do compare-and-swap writes. `getVersioned` in
  `@thaddeus.run/store` reads a value with its version, and `putIf` writes only
  when the key is still absent or still has that version, answering `conflict`
  otherwise (#293). `MemoryBackend` and `FileBackend` in `@thaddeus.run/persist`
  and ThadHub's Durable Object backend implement it. Each backend says where its
  writes are atomic: `process` for the first two, `shared` for ThadHub.
  `BackendError` with code `unavailable` marks a write that changed nothing.
  `docs/backend-conditional-writes.md` is the contract, and one conformance
  suite checks every backend against it, under racing writers, restarts, writes
  that fail partway and, for `FileBackend`, a writer killed mid-write.
  `Authority.land` is its first caller.

- `thaddeus serve --s3 s3://bucket/prefix` keeps a server's store in an
  S3-compatible bucket (AWS S3, Cloudflare R2 or MinIO) instead of a data
  directory. `--s3-endpoint`, `--s3-region` and `--s3-path-style` say how to
  reach it, credentials come from the standard AWS chain, and the Docker image
  reads `THADDEUS_S3` and friends. Without `--s3` nothing changes. The new
  `S3Backend` in `@thaddeus.run/persist` passes the conditional-write
  conformance suite against MinIO, with `shared` conditional writes on S3's
  `If-Match` and `If-None-Match`. `thaddeus store-copy` moves a stopped server's
  store between a directory and a bucket and compares every key.
  `docs/s3-backend.md` covers errors, migration, rollback, backups and recovery.
  A server is still single-node: run one per bucket prefix.

- `thaddeus store-inventory` reads a stopped server's store and prints one
  digest over every key and its SHA-256, and with `--out` writes each key's size
  and checksum to a file to keep beside a backup. `thaddeus store-verify` checks
  a store against another store, read now, or against such a file, and names
  every missing, extra and changed key. A second shared conformance suite checks
  the plain `Backend` methods (`get`, `put`, `putIfAbsent`, `delete`, `list`,
  `openScan`) on `MemoryBackend`, `FileBackend`, `S3Backend` and ThadHub's
  backend, under racing writers, restarts, writes that fail partway and writers
  killed mid-write. `moonx bench:drill` backs up a real server, restores it into
  a clean environment, migrates it to a directory or a bucket and rolls it back,
  checking what users see after each step. `docs/backend-recovery.md` has the
  contract, the runbooks and the recorded drills.

### Changed

- Landings and reads reuse previously computed history. Symbol queries use one
  graph snapshot for all callers (#311).

### Fixed

- The server enforces `thaddeus grant --max-spend` on successful lands. Each
  contributing delegate spends one unit per land, even for a batch. Retries cost
  nothing (#325).
- The server encodes at most one page and one extra record at a time during a
  pull, reducing memory use on large repositories (#323).
- A server's memory no longer grows with everything it stores. Before, the
  timed-reveal scan opened every repository at startup and every second after,
  and an open repository holds all its encrypted objects in memory, so a store
  larger than the machine's memory ran the server out of memory at boot. On
  2026-12-13 this took ams1 down: its 512 MB machine ran out of memory and then
  stalled for over two hours, and Fly never restarted it because a failing
  health check does not restart a machine. The scan now opens only repositories
  with a reveal due, found from their small pending-reveal records, and open
  repositories are kept within an estimated byte budget, least recently used
  closed first, except the repository opened last and any that a request or a
  live pull cursor is using. `thaddeus serve --repo-cache-bytes` (or
  `THADDEUS_REPO_CACHE_BYTES` in the container) sets the budget, default 256
  MiB, and `serve` logs a `repo cache:` line for each repository it opens or
  closes, with its size and the process's resident memory. ams1's `fly.toml` now
  asks for the 2 GB it was scaled to.
- A revocation request that names nothing to revoke is refused as `malformed`.
  Before, the authority crashed on it before it checked the signature, so a host
  answered 500 to anyone who sent one.

## [0.1.14-alpha] - 2026-12-06

### Added

- ThadHub's why page, `/:org/:repo/why/:version`, says who asked for a version
  and why its changes were made (#272). It shows ThadHub's own record of the
  version, the owner's signed head record the version reproduces, and each
  operation's signed why: the actor, the kind it declared, intent, reasoning and
  task. The Worker checks every signature itself, and a claim that does not
  check out stays on the page marked `[unverified]`. Prompts are never shown,
  and an operation on a path the viewer may not read is only counted.
  `GET /api/why/:org/:repo/:version` answers the same. Both read the stored
  records through `Migrator.why` in `@thaddeus.run/migrate`.

- `@thaddeus.run/trust` names the states a signed record can be in, each with a
  mark, a meaning and what a reader still trusts once it checks out:
  `[verified]`, `[attributed]`, `[stale]`, `[revoked]`, `[unverified]`,
  `[unverifiable]` and `[omitted]` (#273). ThadHub and the CLI print their marks
  from it. On ThadHub each mark opens a card that says who signed, who checked
  and what is left to trust, and the person a web session acted for is marked
  `[attributed]`, never as a signer.

- ThadHub counts what each organization stores and what each organization and
  user transfers over 30 days, and refuses work past a limit (#275). The
  defaults are 5 GiB stored per organization, 50 GiB transferred per
  organization and 25 GiB per user; `moonx hub:limits` changes one. The storage
  limit refuses only the migration steps that store data, never a read. A
  transfer limit answers 429 with `Retry-After`, and a page sends its reader to
  `/limit`, which says which limit and when it eases. `/:org/settings/usage` and
  `/settings/usage` show the numbers.

- ThadHub's change page says how much a version changed, under its tree of
  changed files: the files, the lines added, the lines deleted, and the lines of
  every patch with the context around each edit. The migration stores each
  patch's line counts beside its size, `Migrator.patchStats` in
  `@thaddeus.run/migrate` reads them, and `/api/changes/:org/:repo/:version`
  answers them added up as `lines`, over the files the viewer may read.

- ThadHub counts the lines of a change that was migrated before line counts were
  stored, the first time someone opens it. Such a change answers `lines: null`;
  its page then asks `POST /api/changes/:org/:repo/:version`, which counts a
  bounded slice of the changed files a call with `Migrator.countPatchLines` and
  stores each count beside its patch, until none is left. The three rows turn a
  spinner meanwhile. A stored patch is counted from its text or from the facts
  of its sides; a file with no stored patch gets the lines of the patch the
  migration would build. A reader counts only the files they may read. Only
  lines are stored, so `PatchStats.bytes` is null for a file that had no size,
  and the parts of the change stay as they were.

- ThadHub's change page shows one loading screen from the click that opens it
  until its first files are drawn. The bars, the tree and the first diff then
  show together. The next files show as the reader scrolls, so the status line
  has no button for them; `Retry` stays for a part that failed.

- ThadHub's file page shows a spinner over the open file, with the path that is
  on its way, while the page data of the file a reader clicked in the tree
  loads.

### Changed

- `thaddeus log` prints a why whose signature does not check out quoted, after
  `[unverified]`, so a tampered intent cannot pass for a signed one (#273). A
  why that checks out prints as before, and `--json` is unchanged.

- ThadHub has a new look and frame. A rail down the left lists the user's own
  pages (repositories, linked machines, sessions, usage) and every repository
  they may read, by organization. Each page has its heading on a grey ground and
  its content in white panels under it, in Geist, light and dark. The hub shows
  the system's colours until the reader picks the other ones with the switch at
  the foot of the rail; the choice stays in that browser. A repository's
  sections and an organization's are a track of tabs over the page, and a
  version has a switch between its diff and its why. The why page leads with
  what each change was for, with the record that proves it beside it. The
  dashboard lists each organization's repositories under its name, and an admin
  gets a gear beside the name that opens the organization's own pages. The
  members page lists the people and shows one member's grants beside the list; a
  member's scopes are toggles, the bar says when what is shown is not saved yet,
  and the list marks a member with unsaved changes. Removing a member or a
  linked machine key asks first, and the key's question says that the machine
  itself stays logged in until `thaddeus hub logout` runs there. The file page's
  link to its version opens the pinned address, copies it and stays. Trust marks
  are chips that open the same card. Icons are Pierre's (`@pierre/icons`), and
  the tree and the file and diff viewers are still Pierre's, on the hub's panel
  colour and faces. The window no longer scrolls: each pane scrolls by itself.
  Under 768 px the rail is a drawer and panes stack, so the file page fits a
  phone. Pages with data show their shape while it loads, buttons that wait say
  so, and a line runs across the top during a navigation. The current place in
  the rail and in a track of tabs glides from the old one to the new, with
  Motion; a system set to reduce motion gets none of it. A date is in the
  reader's own time once the page runs, and in UTC in the page the server sends.
  The dashboard's heading is "Repositories", and the top bar's "Keys" is
  "Machines" in the rail. No address, API or stored record changed.

- ThadHub's list of a repository's versions is a table: each line says the
  version, the first why it carries, who that why is by with the mark of its
  signature, how many files and lines it changed and when it was recorded, under
  the day it belongs to. A line opens the change, and the why in it opens the
  why page. A version nobody signed a why for says so and names who asked
  ThadHub to record it, marked as attributed. The page comes with the newest
  eight lines and asks for the rest eight at a time as the reader scrolls. Each
  eight are one read of the tenant object under one authorization (`briefs`),
  which answers counts of the changed files and never their paths. The hub
  checks only the one signature each line shows; the why page still checks them
  all. A reader sees no more than the why page shows them: a why on a path their
  grant leaves out is not listed, files they may not read are only counted, and
  a visitor gets no names.

### Fixed

- `thaddeus push` no longer fails with a bare `request failed: 413` on a large
  repository (#276). It sends a push in batches of up to 8 MiB, in op order; an
  op larger than that goes in a request of its own. When the server refuses a
  batch as too large, the batches shrink. An op the server refuses even on its
  own fails with its path, and with the server's limit when the server says what
  it is.

- ThadHub's usage tables line up their numbers, hang each key under its member
  and say what each row counts (#276).

- ThadHub's dashboard sent the viewer's grants along with their repositories,
  and a grant names the paths it leaves out. The page now gets the names of the
  organizations and repositories only.

- Ticking a scope for a member on ThadHub's members page dropped the paths that
  member's grant left out, so the next Save removed the exceptions. The grant
  now keeps them.

## [0.1.13-alpha] - 2026-12-02

### Added

- A grant in `@thaddeus.run/authority` can leave paths out with `except`, a list
  of `dir/**` or exact paths, and an action can too. An exclusion wins over
  every other grant of the same scope in the same repository. A request over a
  wider pattern is refused unless its own `except` covers each exclusion it
  touches. Key custody, head advancement, queued tickets and the audit records
  hold to it. A grant or action without `except` signs and encodes as before, so
  older clients keep working.

- `Migrator.snapshot` in `@thaddeus.run/migrate` answers one version of a
  cut-over view with its number, revision, time and the view's head version. A
  migration step over the whole repository refuses an authorization that leaves
  paths out.

- ThadHub's file page names the version it shows and its revision. An address
  with `?at=<version>` keeps showing that version: the tree, the file and the
  raw download, including files deleted since. The changes list and each change
  link to the files at that version.

- An admin can leave paths out of a member's grant on the members page. The
  member's tree, files, earlier versions, raw downloads and change pages leave
  those paths out from their next request, and a change counts them as hidden.

- An admin can make a ThadHub repository public on its settings page. Anyone
  with its address then reads all of it without signing in. The organization's
  tenant policy names a public reader with read on that repository, and every
  such read is signed by that key and checked like any other. A visitor who is
  not signed in is limited to 120 requests a minute per address, and all such
  visitors of one organization to 600 a minute. Making it private again stops
  those reads from the next request.

- ThadHub's file page highlights in a pool of Web Workers, one fewer than the
  machine's cores and at most four. Only the file and change pages start it. For
  a text file over 256 KiB, a script in the page's head starts the download
  before React hydrates. The page highlights the first lines as they arrive and
  shows the whole file once a worker has highlighted it. The page takes a file's
  size, line count and type from the facts stored at upload, so it no longer
  reads a large file before it answers. On a production build a 100,000-line
  file showed its first lines highlighted in a median of 813 ms.

- ThadHub's change page streams a version's patches in parts. The patches are
  the ones the migration stored. The hub builds the patch of an added or deleted
  file, or of a change too large to diff, from the file as it serves the part.
  It opens each such file by its content id, so a part reads the version's file
  list once however many files it holds. An added, deleted or rewritten file
  whose two sides pass 8 MiB together shows as too large, and the part never
  opens it. One CodeView shows a window of consecutive files, at most 300,000
  lines besides the files on screen, and a status line names the files in it.
  The page shows more files when the reader comes within two screens of the end
  of the window, reads one part ahead, and reads the part before the window
  again when the reader scrolls back to its top. Opening a file in the
  changed-file tree that is outside the window starts a new window at that file.
  Expanding a diff's context reads both versions of that file from `/api/raw`
  with `?at=`. On a production build a change of 1M patch lines showed its first
  changed line in a median of 630 ms.

- `moonx hub:perf` (`ee/hub/test/perf/measure.ts`) times the tree, file and
  change pages on a production build. It builds `dist/` with the Vite build
  `alchemy deploy` runs and serves it in workerd with local Postgres, Durable
  Object and R2 storage. It stops before timing anything unless the page loads
  hashed assets from `dist/client` and React runs in production mode.
  `PERF_CHANGE_LINES`, `PERF_SEED_LINES` and `PERF_ADDED` choose the change it
  times.

### Changed

- ThadHub's file tree starts with every folder closed, except the ones that lead
  to the open file. The tree of changed files on a change page still starts
  open.

- ThadHub takes a migration in bounded steps: `open`, `evidence`, `finish`,
  `missing`, `upload`, `patches`, `verify` and `cutover`. Each request keeps its
  progress in the tenant object's storage, and each does a bounded amount of
  work except `finish`. That final evidence check holds the metadata of every
  operation at once, about 1 KB per operation, so its memory grows with the
  repository. No step after `finish` loads the whole evidence. Evidence goes up
  in parts of at most 4,000 records and 8 MiB unless one record alone is larger,
  files in batches of at most 200 files or 8 MiB, and patches and verify in
  slices of 200 and 500 files. No request body to these steps may exceed 32 MiB.
  The migration also builds and seals each version's patches for the change
  page.

  **Breaking:** the hub answers the old steps `begin` and `put` with 410 and the
  code `cli_too_old`, so moving a repository into a hub needs a newer thaddeus:
  the latest nightly, or 0.1.13-alpha or newer. Before it answers, the hub reads
  the body of those steps, up to 64 MiB rather than the 32 MiB cap of the steps
  above, so an old CLI gets the 410 and not a closed connection.
  `MigrationTarget` in `@thaddeus.run/migrate` requires `putMany` and no longer
  has `put`.

- `thaddeus hub migrate` runs those steps and prints a line for each. It keeps
  the consent it signs until the cutover, so running the same command again
  after a failure goes on under it: it sends no evidence the hub already has,
  uploads only what the hub lacks, and patches and verify go on from where they
  stopped. When the keyless server closes a read before answering, as
  `thaddeus serve` did while it loaded a 15,000-file repository from disk, the
  CLI sends the read again, up to 30 times. Before the cutover it reads only the
  source's view heads, not the whole source again.

- ThadHub's `/api/changes/:org/:repo/:version` no longer takes `?page=` or
  answers `texts`, both versions of 50 files at a time. Without `part` it
  answers `version`, `files` (each changed path the viewer may read, with its
  kind), `hidden` and `parts`, the `start` and `count` of each part. `?part=n`
  streams that part as `application/x-ndjson`, one line per file:
  `{"path","kind","binary","patch"}`, where `patch` is the file's patch in git's
  format, or null for a binary file. The hub signs each part for exactly its own
  paths. A `part` that is not a whole number answers 400 `malformed`, and a part
  past the last the shared 404.

### Removed

- Nightlies no longer report to the status page's Releases heartbeat. The job
  failed every nightly with a 404 from the heartbeat URL and marked healthy runs
  as failed.

### Fixed

- ThadHub's sign-in limit counts across every Worker isolate and location. One
  `RateLimiter` Durable Object per address and path decides and stores the
  count, so an eviction does not reset it. Better Auth's own rules apply: 3
  requests per 10 s on sign-in paths and 5 per minute for sign-in links. If the
  object cannot be reached, the request fails. Before, each isolate counted on
  its own, and 40 quick sign-in link requests from one address got 32 answers
  of 200.

- A 15,000-file migration no longer stalls at the first upload. Before, `begin`
  took the whole evidence in one request and the tenant object kept all of it in
  memory, and the first upload held workerd at 100% CPU for over 1 h 45 min. On
  the KVM host under `alchemy dev`, the same repository of 6 versions now moves
  in through `thaddeus hub migrate` in 1 min 50 s from start to cutover, and a
  run killed during the patches finishes on the next run without sending
  evidence again.

### Documentation

- `docs/thadhub-scale-verification.md` records the 15,000-file runs, before and
  after the bounded steps, and what they did not show. `ee/hub/README.md`
  describes the migration steps, resuming, and the 410 for older CLIs.

- `docs/thadhub-scale-verification.md` records the file and change pages on a
  production build, including changes of 1M lines through a real migration and
  of 10M lines seeded through the test hook `/__test/seed-patches/:org`, which
  `ee/hub/README.md` lists. It compares the final numbers with each target,
  times a version that adds 3,000 files before and after the change route
  stopped reading the file list per file, and states the known limit of opening
  a 16 MiB file in the tenant object.

## [0.1.12-alpha] - 2026-12-01

### Added

- ThadHub runs at <https://hub.thaddeus.run> (THA-47). Its signing key and root
  key live in AWS KMS, used through a runtime user that may only sign with one
  and wrap with the other; the product database is a PlanetScale Postgres behind
  Hyperdrive with its query cache off; sign-in email goes through Resend. A
  GitHub Actions workflow migrates the database, deploys through Alchemy and
  smoke-checks the result on every push to `main` that touches the hub. Link
  starts and approvals are also rate limited across Worker isolates.

- ThadHub (THA-54 / #108), the first hosted web app, in `ee/hub` under the FSL.
  People sign in with GitHub or a 10-minute email link. A web session lasts 8
  hours from sign-in, ends after an hour without use, and can be signed out from
  any other browser; its cookie is `__Host-`, HttpOnly, Secure and SameSite=Lax,
  and every write must come from the site's own origin. Users create
  organizations, add members by email and set per-repository grants by scope and
  path; each organization's tenant policy is derived from that and signed by the
  acting admin. The browser holds no key: ThadHub signs for a web session with a
  per-user web key wrapped by the root key (ADR 0007), and each session holds
  one revocable session credential per organization. Repositories moved in from
  a Thaddeus server show their files and each version's changes through Pierre's
  trees and diffs, and every read is checked against the current policy, with
  one identical 404 for anything the viewer may not see. It runs as one
  Cloudflare Worker with one Durable Object per organization, set up by Alchemy;
  THA-54 runs it under `alchemy dev`, and the deploy comes with THA-47.

- `thaddeus hub login`, `migrate`, `status`, `rollback` and `logout` link a
  machine's own key to a hub user with a device code, as GitHub's CLI signs in,
  and move a keyless repository into a hub organization. Every request is signed
  by the machine's key with a single-use proof bound to the exact request; no
  bearer token exists. An interrupted migration resumes from the files the hub
  still lacks.

- `@thaddeus.run/identity/workerd` makes libsodium run its WebAssembly build in
  Cloudflare Workers, which refuse to compile WebAssembly from bytes. In workerd
  it signs and verifies about 35 times faster than the JavaScript fallback did,
  and `cryptoBackend()` reports which build is running.

- `@thaddeus.run/migrate` reads any migrated version (`versions`, `treeAt`,
  `readAt`) and lists what a version changed against the one before it
  (`changes`), filtered by the credential's paths with a count of the changed
  paths it may not see. `transferTo` sends missing files to any
  `MigrationTarget`, such as a hub over HTTP. `Authority.headAt` returns the
  service head record of an earlier version.

- `@thaddeus.run/migrate` (THA-151 / #220) moves a repository from the keyless
  server into trusted-service storage. The owner's client clones every signed
  view, signs a consent that names the service, the target tenant and
  repository, the exact history with its revision at every version, and an
  expiry, then decrypts and sends one file at a time. No key leaves the owner's
  machine. The service accepts the consent only from the DID that signs the
  source's head chains, using that owner's own credential, and keeps every
  original signed record unchanged after checking it. Each file must hash to the
  content id the owner signed. An interrupted import resumes from the files
  still missing. Verification reopens every sealed file and rebuilds every
  version's revision before cutover, which refuses a source that moved and
  writes each source version as a service head record. Rollback withdraws the
  trusted copy while no service history goes past what was migrated, and a
  deterministic export can be checked offline and restored into a keyless
  repository store. The keyless server is unchanged.

- `@thaddeus.run/authority` (THA-150 / #219) defines how a trusted service
  authorizes browsers, external agents and integration workers. A member of a
  tenant's policy gets a credential with separate `read`, `edit`, `execute`,
  `review` and `integrate` scopes, limited by repository and path, that lives at
  most an hour for agents and workers and 12 hours for humans. A member can also
  issue a narrower agent session to an agent key it runs. Every use is signed by
  the credential's holder key with a single-use nonce that stays used after a
  restart, and is checked against the policy current at that moment, so
  narrowing a policy or revoking a credential or DID takes effect at the next
  use. `KeyCustody` keeps one data key per repository, stored only wrapped by a
  root key provider, and audits every plaintext read and write before it
  returns. `advance` moves shared history under an `integrate` authorization
  that covers every changed path, and signs a record that names who asked
  separately from who signed, as ADR 0006 decides. Queued work re-checks its
  authorization when it starts and redeems once. Policy changes, revocations and
  advancements for a tenant run one at a time, and atomic creates stop two
  writers from forking a policy or a history chain. The server does not use the
  package yet.

- `thaddeus update` replaces an installed binary with the newest build on your
  update channel, and updates a `lazythad` that sits beside it.
  `--channel release|nightly` switches the channel and saves it in
  `~/.config/thaddeus/config.json`. With no saved channel, a binary stays on the
  channel it was built from. Switching from a nightly to `release` installs the
  release even though it is older. `--check` prints the installed and newest
  versions without installing anything. The command checks every download
  against the release's `SHA256SUMS` and replaces nothing unless all of them
  match. An npm install prints the `npm install -g` command to run instead, and
  a run from source refuses to replace anything.

### Fixed

- The landing page's status link opens https://status.thaddeus.run instead of
  doing nothing, and its version now follows `packages/cli/package.json` instead
  of a hand-edited copy.

### Documentation

- The THA-151 design in
  `docs/superpowers/specs/2026-11-06-tha-151-repository-migration-design.md`
  holds the migration contract. CONTEXT gains Migration consent, Evidence,
  Cutover and Rollback.

- ADR 0006 decides that the trusted service records history advancements and
  change journal entries, and that only an actor's own signature over the
  content is shown as theirs. The THA-150 design in
  `docs/superpowers/specs/2026-11-06-tha-150-trusted-service-authority-design.md`
  holds the authorization contract. CONTEXT gains Tenant, Scope, Credential,
  Agent session, Service record and Actor claim.

- Decided semantic authority and mixed-edit transactions for THA-113 / #169 in
  ADR 0005 and `docs/specs/2026-10-18-thaddeus-semantic-authority-design.md`.
  File content plus a per-workspace change journal is authoritative, and the
  symbol graph is a projection that can be rebuilt. The design defines lossless
  handling, symbol identity, stale-graph preconditions, checkpoint binding and
  rollback, records an observed baseline of the shipped `rename`, and proposes
  TypeScript and JavaScript as the first language family. Nothing in it is
  implemented yet. CONTEXT gains the terms it uses, and ARCHITECTURE, section 4
  of the architecture contract and the pillar 08 design point to it.

## [0.1.11-alpha] - 2026-10-18

### Added

- Explicit `--actor-kind human|agent:<name>@<version>` declarations for signed
  explanations from `push -m` and `rename -m`, validated before mutation.
- A compiled CLI agent-governed demo through `make demo`, covering scoped
  delegation, owner landing, protected paths, operation budgets, queries, and a
  separately authorized reviewer veto.
- Shared release-version checks across package manifests, lock entries,
  launchers, the TUI, and the active README. Release builds use the verified
  tag's commit and check downloaded binary versions before publication.

- A wire protocol version. Servers answer `GET /version` with
  `{ version, protocol }` and stamp every response with `x-thaddeus-protocol`
  and `x-thaddeus-version`. The client sends `x-thaddeus-protocol` on every
  request; a mismatch gets a 426 before authentication and a message that says
  whether to update the CLI or the server. Requests without the header, such as
  `lazythad`, still work. `ARCHITECTURE.md` states when to raise
  `PROTOCOL_VERSION`.

- A nightly release channel. Every six hours, if `main` has commits after the
  last nightly, `release.yml` builds it as
  `<next patch>-nightly.<UTC date>.<run>`, for example
  `0.1.11-nightly.20261017.42`. It publishes a GitHub prerelease that never
  becomes the latest release and npm launchers under the `nightly` dist-tag; a
  guard step fails the run if either would publish any other way. Dispatches
  take `channel` and `dry_run` inputs. `THADDEUS_CHANNEL=nightly` makes
  `install.sh` install the newest nightly. The new
  `packages/cli/scripts/set-release-version.ts` rewrites every file the
  release-version check validates, from the list that check exports.

- Alpha release tags deploy the hosted server. After the GitHub release of a
  pushed `v*` tag, the `deploy` job in `release.yml` deploys ams1 (Fly app
  `thaddeus`) from the release commit. It then waits until
  `https://ams1.thaddeus.run/version` reports the release version. Fly's GitHub
  auto-deploy is off. `FLY_API_TOKEN` lives in the `production` environment,
  which only `v*` tags may use, so nightlies, dry runs and dispatched releases
  do not deploy. A release run never rolls ams1 back: if ams1 already reports a
  newer version, the deploy is skipped. `docs/deploy.md` keeps a manual
  `fly deploy` fallback, which is also the way to roll back on purpose.

- Alpha releases also move npm `latest` for `@thaddeus.run/cli` and
  `@thaddeus.run/lazythad` up to the new version, never backwards, so a bare
  `npm i -g @thaddeus.run/cli` installs the newest alpha. Nightlies never touch
  `latest`. `gh workflow run release.yml -f channel=promote -f tag=<tag>` points
  `latest` at an existing release without rebuilding and may move it back. The
  workflow now pins npm 11.21.1, which can move dist-tags over trusted
  publishing. Each package needs "Allow npm dist-tag" enabled once on npmjs.com.

- THA-6 / THA-24: owner-signed scoped reviewer capabilities, reviewer-only veto
  submission, durable revocation and withdrawal history, per-reviewer limits,
  and client/CLI management. Review authority grants no code upload or land
  rights.

- Durable per-owner storage quotas on the server: limits on repositories,
  retained encrypted objects and object bytes, plus creation-rate windows.
  Delegated uploads count against the owner. `docs/repository-quotas.md`
  describes the limits and their metrics.

- `thaddeus init` initializes a repository in place, with identity setup as a
  separate step (THA-27).

- `thaddeus triage` hands a broken setup to your own Claude or Codex, which
  files an issue only if you agree. Server credentials are redacted from the
  context it sends.

- A landing page for thaddeus.run in `apps/landing`, built on TanStack Start: a
  hero, a live operation log, how-it-works sketches, a features grid that marks
  planned items, a security panel, a glossary and About, in light and dark
  themes with reduced-motion support. It deploys to Vercel through Nitro.

- Every scheduled nightly reports to the status page heartbeat, including the
  runs the gate skips, so a quiet day is not an outage. A nightly with a failed
  job reports a failure instead.

- Release notes. Pull requests get a `type:*` label from their Conventional
  Commits title (`pr-type.yml`), and `.github/release.yml` groups the notes
  GitHub generates by those labels. Nightly release pages list the pull requests
  merged since the previous nightly. An alpha release page opens with the
  version's `CHANGELOG.md` section, followed by the install commands and the
  grouped pull-request list; release preflight fails when the section is
  missing.

### Security

- The landing page moved `@tanstack/react-start` from 1.168.25 to 1.168.61, past
  the cross-site scripting fix for CVE-2026-102989, after Vercel refused to
  deploy the vulnerable version.

- Require explicit reviewer authority for veto ingestion and recheck grant scope
  and lifecycle during land. Write delegation alone cannot veto. Existing
  non-owner v1 vetoes become audit-only; owner v1 vetoes remain effective.

### Changed

- Updated the current README version and first-run sequence. Getting-started's
  corrected `clone acme/web` destination remains `./web`; the demo exercises
  both default and explicit clone destinations.

- `blockOnVeto` requires an explicit reviewer allowlist. Empty means trust
  nobody. Hosts may supply a predicate for scope and lifecycle checks.

- Licensing. The root `LICENSE` keeps everything under Apache-2.0 except `ee/`,
  which holds ThadHub, the hosted product, under the Functional Source License
  (`FSL-1.1-ALv2`, converting to Apache-2.0 two years after each release).
  `ee/README.md` says what belongs there; external pull requests to `ee/` are
  closed until a contributor agreement exists.

### Fixed

- GitHub release notes now install the npm launchers with the release's
  dist-tag, such as `@thaddeus.run/cli@alpha`. The bare package names resolve to
  npm's `latest` tag, which still points at 0.1.0-alpha.

- The CLI ignores a `config.json` that is not an object instead of failing on
  it.

- Ignore rules are refreshed after an `init` recovery rollback.

### Removed

- The shipped implementation plans under `docs/plans` and
  `docs/superpowers/plans`, the June research notes at the repository root, and
  the backup copy of the manifesto. The design specs, ADRs and verification
  reports stay.

### Documentation

- Ratified the agent-first architecture and migration contract for THA-33 / #86
  in `docs/agent-first-architecture.md`, with ADR 0003 on the trusted
  code-processing service and ADR 0004 on hosted workspaces and external agents
  first. README, ARCHITECTURE, CONTEXT, getting-started, the server README and a
  dated manifesto amendment now match it. The P11 to P14 roadmap table moved
  into the contract's appendix, and the Linear build order is the single queue.

- A contribution policy in `CONTRIBUTING.md` with pull request and issue forms
  and a security policy, enforced by the `contribution-triage` skill; the
  `verify-thaddeus` skill exercises a change through the real CLI. Pull requests
  are labelled by size and vouch status.

### Roadmap

The single ordered queue is the Linear view **Thaddeus build order**, sorted by
title ascending and copied into
[docs/agent-first-architecture.md](docs/agent-first-architecture.md) §6. The P11
to P14 status snapshot that lived here is preserved in that document's appendix.
The five-lens analysis remains at <https://4xibq00df3aj.postplan.dev/>.

## [0.1.10-alpha] - 2026-09-11

### Added

- **Defensive limits and bounded pagination (#62 / THA-9).** Collection routes
  now use opaque rotating cursors, bounded snapshots and scanners, configurable
  request/archive/field/page limits, and stable errors. SDK and CLI consumers
  drain pages, retry invalidated snapshots, reconstruct pulls, and chunk
  reputation imports while preserving complete results.
- **Deployment controls for limits and pagination.** Server options, CLI flags,
  container variables, Fly configuration, metrics, and documentation expose the
  new bounds and cursor lifetimes.

### Fixed

- **Pagination review findings.** Correct result reassembly, deterministic
  ordering, cursor invalidation, validation, cleanup, and shutdown behavior.

### Documentation

- Preserve the expanded Linear-backed portfolio roadmap and the July 23 Safe
  Agent Mode design. Safe Agent Mode remains a design, not a released command.

## [0.1.9-alpha] - 2026-07-14

### Security

- **Reputation attestations now fail closed against farming (#79 / THA-26).**
  Reputation gates require an exact host-DID allowlist and count one event per
  `(subject, repo, kind, ref)` while retaining every trusted proof for audit.
  Merge issuance verifies repository/ref/author bindings and excludes
  owner-authored operations in the owner's repository. Merge and release proofs
  share a durable per-subject rolling-hour ceiling of 20, with fixed-label
  metrics and fail-soft repository operations when signing or limiter storage is
  unavailable. Production signing uses a validated customer-managed AWS KMS
  Ed25519 key through short-lived Fly workload identity; the data volume no
  longer contains or initializes a host seed. The local `serve --host` path is
  retained as development-only compatibility.

- **Replay nonces survive single-node restarts (#61 / THA-8).** Signed routes
  now atomically consume opaque, domain-separated nonce keys through a required
  backend capability before parsing or mutation. `MemoryBackend` and the
  single-node `FileBackend` provide bounded map/min-heap indexes; the file
  backend stages and hard-links versioned hidden records, lazily rebuilds after
  restart, and fails closed on corrupt or excessive state. Operators gain
  capacity/skew controls, stable generic 401, saturation 429 + `Retry-After`,
  unavailable 503 responses, and fixed-label privacy-safe metrics. The public
  in-memory cache remains compatible; distributed CAS stays deferred to P14.

- **Shared view heads are owner-signed and monotonic (#73 / THA-20).** The log
  package now defines canonical `HeadRecord`s, complete-chain and exact-snapshot
  verification, and a durable fail-closed `HeadStore`. Server shared views no
  longer trust raw pointers: create, branch, pull, bootstrap, and land use full
  signed chains, with owner-only shared-head authority. Clone and pull pin the
  owner and accepted prefix, reject rollback/fork/gap/scope/signature and
  withheld/injected-operation attacks, and move local views only from verified
  heads. CLI clone supports `--owner`; unsigned legacy views migrate with the
  clean-copy, owner-only `pull --bootstrap-head` flow. Delegates may upload
  signed operations but cannot claim publication without an owner-signed land.

  **Breaking:** v0.1.8-alpha clients cannot create or land against a
  v0.1.9-alpha server. Update the CLI first; owners of unsigned legacy views
  must migrate from a clean, not-ahead working copy with
  `thaddeus pull --bootstrap-head`.

- **Request bodies are bounded before authentication or buffering (#75 /
  THA-22).** Recognized POST routes enforce a configurable 16 MiB default with a
  `Content-Length` fast rejection and a streamed cumulative guard, while the Bun
  host adds a native one-byte-overflow sentinel ceiling. Oversize requests
  return stable 413 responses before signature verification, parsing, locks, or
  persistence. Prometheus metrics expose configured limits and fixed-label
  application rejection counters without request content.

## [0.1.8-alpha] - 2026-07-12

### Security

- **Capability signatures and reads now bind the content they authorize (#72).**
  Domain-separated v2 capability signatures cover the sealed `wrapped_key`,
  malformed capabilities fail closed, and reads recompute the decrypted
  plaintext address against the `plaintext_id` authenticated by the signed
  operation. Same-ciphertext re-pushes replace stale seals with the current
  re-wrapped capability, preventing an old content key from winning lookup after
  rotation. This closes the demonstrated untrusted-server content substitution
  path.

  **Breaking:** v1 capability signatures no longer verify. Deployments with
  persisted `cap/*` or `pending/*` records need a data reset or client re-push.

### Fixed

- **Rename history and CLI alias installation.** Fixed rename-history handling
  and CLI alias installation, and fail early when an alias destination conflicts
  with a directory.

### Documentation

- **Published the substrate analysis and consolidated the active roadmap.** The
  five-lens security/product/code-quality/manifesto review and ThadHub plan now
  ship as a self-contained document, while P11–P14 tracking and the Part 2 exit
  gate live under `[Unreleased]` in this changelog.

## [0.1.7-alpha] - 2026-07-12

### Added

- **Signed-request replay protection.** Every signed mutation now carries a
  random nonce covered by the request signature. Servers retain accepted
  `(signer, nonce)` pairs in a bounded, expiring cache and reject replays for
  the full five-minute timestamp-validity window, failing closed when the cache
  is full.

- **P10 portable reputation.** Fully dual-signed contribution histories now move
  between instances as deterministic `thaddeus.reputation.v1` JSON archives.
  `thaddeus reputation export` writes stdout or a file; `reputation import`
  reads a file/stdin or copies directly with `--from`. Imports are strictly
  verified, signed by the archive subject, persisted as one content-addressed
  delta, and idempotent. Destinations retain valid foreign attestations but
  count them in profiles and `--min-merges` only for host DIDs configured with
  repeatable `serve --trust-host` (the local host is trusted automatically).

## [0.1.6-alpha] - 2026-07-11

### Added

- **P9 agent rate windows.** Delegations accept an optional signed
  `maxChangesPerHour`; `thaddeus grant <did> --max-changes-per-hour N` caps how
  many ops the agent may land within any trailing hour, composing with the
  lifetime `--max-changes` cap. Enforcement is server-side at land with a
  distinct rejection reason. Records without the field sign the exact legacy
  tuple, so every existing grant keeps verifying. The hourly window is
  in-memory: durable lifetime meters replay outside it, and a server restart
  forgets the current hour.

- **P8 Watch / Subscriptions.**
  `thaddeus watch [symbol] [--kind <event>]... [--interval <duration>] [--json]`
  now polls the existing atomic public-ciphertext pull route into an isolated
  in-memory mirror, takes a silent baseline, and streams line-oriented text or
  JSONL semantic events derived locally within the reader's decryption boundary.
  Optional symbol filters resolve to a stable id and follow verified signed
  remote renames; event-kind filters are repeatable. The command never changes
  checked-out files or the durable working-copy store, keeps diagnostics out of
  JSON stdout, retries transient polling failures sequentially without advancing
  the baseline, and aborts cleanly on Ctrl-C. Lazythad now refreshes public
  remote views every two seconds in a non-blocking, single-flight worker while
  preserving selection and last-known-good data. This is polling, not durable
  offline delivery, SSE/WebSockets, or server-side semantic processing.

- **P7 timed reveal.** Repo owners can schedule committed file content for
  public release with `thaddeus schedule-reveal <path> --at <ISO>` or trigger a
  due release with `thaddeus reveal <path>`. The client creates the signed
  public capability locally, the server persists it outside normal pull
  responses and scans due reveals every second, and fresh clones can decrypt
  released content through the well-known public membrane. Scheduling is
  idempotent, manual triggers cannot bypass the server clock, and
  rotate-and-recall preserves pending reveals across key changes. As documented
  by the P02 design, unattended reveal is store-honest: scheduling trusts the
  selected host not to unwrap or publish that file's capability early; trustless
  time-lock crypto remains deferred.

- **P6 query surface.** `thaddeus query` now exposes the existing `CodeDB` joins
  as `why`, `touched-since`, `by`, `callers`, and `references`, with stable JSON
  output, current-branch scoping, unique symbol/op prefixes, inclusive time
  windows, and decryption-bounded semantic answers. Queries are local and
  read-only over committed state; `thaddeus why` remains an alias.
- **Local lazythad query views.** Press `/` inside a matching working copy to
  run the five query forms through `thaddeus query --json` and browse results in
  the existing activity/detail panes. The remote browser remains keyless: the
  TUI invokes the CLI without a shell and never reads identity keys itself.

## [0.1.5-alpha] - 2026-07-09

### Added

- **P5 immutable signed releases.** Repositories can now publish policy-gated
  release records that bind an immutable tag to the server's committed view
  heads and reachable commit ids. Records carry signed notes and artifact
  metadata (URI, SHA-256, size, and media type) without uploading artifact
  bytes. Public list/detail routes, verified client methods, `thaddeus release`
  and `thaddeus releases`, JSON output, owner/delegate/allow-list creator
  policy, and optional host-attested release reputation are included.
- **`lazythad` release activity.** Press `t` to switch the middle and detail
  panes between the operation log and signed releases; refresh now loads both,
  and release detail shows its signer, view, history counts, notes, and
  artifacts.

### Fixed

- **Hosted deployment configuration matches the live Fly volume.** `fly.toml`
  now targets app `thaddeus` in `ams`, mounts the existing `data` volume at
  `/data`, and keeps host attestation enabled without renaming or migrating the
  volume.
- **`lazythad` decodes persisted pull records.** The client now unwraps the
  server's `tplv1` persistence envelope before decoding log entries, retains
  raw-JSON compatibility for older fixtures, and skips corrupt or unknown
  records without losing the rest of the view.

## [0.1.4-alpha] - 2026-07-09

### Added

- **P9 rotate-and-recall is pulled forward.** `thaddeus revoke <did>` now
  fetches the current remote branch into an internal inspect view, rotates every
  readable object to a new content key, uploads the recalled ciphertexts/caps in
  the owner-signed revoke request, and quarantines the DID on the server under
  one repo lock. Fresh clones no longer receive keys for recalled content.
- **P4 per-repo policy is selectable over the wire.** Repos now persist a
  versioned land policy under server metadata, readable with `thaddeus policy`
  and owner-selectable with `thaddeus policy set`/`clear` without a server
  restart. The server now wires the dormant policy gates into `land`: protected
  path restrictions, typed standing queries (`forbidDeletes`, `forbidPaths`),
  required verified provenance, and required verified checker provenance
  (`requirePassingChecks`).

## [0.1.3-alpha] - 2026-07-09

### Added

- **P3 conflict UX: views to look, workspaces to touch.** New
  `thaddeus show [--view <branch>] [path...]` inspects committed content without
  touching the working tree: no path lists readable files, paths print text
  content, and binary files are reported by size. `thaddeus diff` now supports
  read-only branch comparisons with explicit view flags (`--from <branch>` /
  `--to <branch>`, either side omitted = the current working copy's branch)
  while preserving the existing working-tree and `--staged` modes.
  `thaddeus land <branch> --dry-run [--json]` previews incoming ops and path
  conflicts without requiring a clean tree, calling server `land`, re-pointing a
  branch, or writing files. Remote views fetched for show/diff/dry-run are
  cached under an internal `land/inspect/...` view, so looking at a branch can
  never clobber the real branch view in a shared store; actual `land <branch>`
  now uses the same inspect cache for its source branch before asking the server
  to re-point.

### Fixed

- **`$HOME` no longer masquerades as a working copy.** `install.sh` installs the
  binaries into `~/.thaddeus/bin`, and `findRoot` matched any ancestor holding a
  `.thaddeus` _entry_ — so for everyone who installed with the official script,
  every directory under `$HOME` looked like a working copy. Repo commands run
  outside a real repo died on a raw `ENOENT … /.thaddeus/config.json` instead of
  saying "not a thaddeus working copy". A working copy is now identified by its
  `.thaddeus/config.json`, which is what actually defines one.
- **`thaddeus reputation` works from anywhere.** Reputation is _server_-wide,
  not repo-scoped, but the command demanded a working copy and ignored
  `--server`. It now resolves the server as `--server`, else the working copy
  you're standing in, else your saved default. (Only an attesting server —
  `serve --host` — co-signs merges, so a non-attesting one reports
  `attested: 0`.)

## [0.1.2-alpha] - 2026-07-09

### Added

- **Branches as copy-on-write workspaces — you never switch a tree (Pillar
  05).** A branch is a name over a head-set (it copies op ids, never files), and
  a working copy is now equally cheap: `thaddeus workspace <branch> [dir]` opens
  a branch as its **own directory over the origin's shared object store** — the
  new directory holds a config and materialized files, never a store copy. So
  working copies are effectively free and unlimited, the **same branch can be
  open in several directories at once** (what `git worktree` forbids), creating
  one never touches the origin (no clean-tree gate, no hijacked tree), and there
  is deliberately **no `checkout`** — `checkout`/`merge` exist only as stubs
  that teach the model. There is no merge ceremony either: **landing is the
  merge** — `thaddeus land <branch>` lands that branch's ops into the current
  one as a single re-point gated by the server's policy (conflict, delegation
  scope, standing veto, any reputation floor). New `branch` (list or create,
  `--json`); the working copy records its branch + shared-store pointer in
  `.thaddeus/config.json` (absent = `main` / own store, so older copies keep
  working), and `status` reports the branch. **Creating a branch introduces no
  operations**, so it bypasses the land policy via a create-only
  `POST /repos/:name/views` (409 if it exists — re-pointing a view must go
  through `land`, where the gates run); landing into a fresh view would
  otherwise have re-checked the entire history against a delegate's path/budget
  scope. `GET /repos/:name/views` lists branches; `OpLog` gains
  `views()`/`hasView()`, and every internal view (`land`'s dry-run and
  `incoming` frontiers) lives under a reserved `land/` prefix so it can never
  surface as a branch. Caveat: the shared store is single-process — don't run
  two thaddeus commands over it at the same instant.
- **Collaboration actually works: capability-sharing + `thaddeus pull`.** A
  `Delegation` conveyed _write_ authority only, so a granted collaborator cloned
  ciphertext it could not decrypt — and because `store.put` seals a new object's
  content key **only to its author**, the owner could not read a delegate's push
  either. Now `thaddeus grant` also re-wraps every object this working copy can
  read for the new member (`store.grant` + `PublicIdentity.fromDid` — a did:key
  embeds the public key, so no key exchange is needed), and every
  `push`/`rename` reshares its new objects to all members (owner + non-revoked
  delegates) before uploading. The server's `push` now **unions** pushed
  capabilities with the ones it already serves — but only when the ciphertext is
  unchanged, since a new ciphertext means a rotated content key — so a stale
  push can never erase a capability granted meanwhile. New `thaddeus pull`
  fetches landed changes into an **existing** working copy (previously the only
  way to get a teammate's work was to re-`clone`); it fast-forwards a clean,
  not-ahead copy, mirrors upstream deletions, and refuses otherwise. Reads are
  now **fail-soft**: a file your identity holds no capability for is skipped and
  reported by `status` instead of aborting `clone`/`status`/`diff` with
  `access denied`. `revoke` stops sharing keys with the revoked did going
  forward; already-shared content is not recalled (revocation cannot un-read —
  key rotation is a later addition).
- **`lazythad`: the log follows the repo cursor.** Arrowing the repo list now
  loads that repo's op log instead of requiring `Enter`. (An empty Log pane
  still means the selected repo has nothing landed on `main`.)
- **Server-side repo management: `thaddeus repos` + `thaddeus delete`.**
  `repos [--mine]` lists a server's repos — the mirror's `GET /repos` now
  includes each repo's owner DID (public info), and `--mine` filters to repos
  your identity owns. `delete <repo> --yes` removes a repo you own via an
  owner-gated `DELETE /repos/:name` (drops the repo's keys + evicts its caches).
  Irreversible — no GC/undo yet, and the server-wide reputation log is left
  intact; `--yes` is required so a fat-fingered name can't wipe a repo.

## [0.1.1-alpha] - 2026-07-08

### Added

- **A default server + `thaddeus use`.** Set a per-user default server once
  (`thaddeus use <url>`, stored in `~/.config/thaddeus/config.json`) instead of
  repeating it on every `create`/`clone`; bare `thaddeus use` shows it,
  `--clear` removes it. `create`/`clone` now resolve the server as
  `--server <url>` flag → a leading `https://` argument (back-compat with
  `create <server> <repo>`) → the saved default, and print a first-run hint when
  none is set. An **optional** official host is offered but never pre-filled:
  `thaddeus use --hosted` opts in to `https://ams1.thaddeus.run` — surfaced in
  the hint, `thaddeus help`, the release notes, and the docs, but always the
  user's explicit choice.
- **The working tree uses a `.thaddeusignore`, seeded from `.gitignore`.** On
  first use in a repo, if there's a `.gitignore` and no `.thaddeusignore`,
  Thaddeus creates a `.thaddeusignore` from it; from then on it reads **only**
  `.thaddeusignore` (edit that to change what Thaddeus ignores — a post-Git tool
  owns its own ignore file). `.git`, `.thaddeus`, and `node_modules` are always
  pruned regardless. `status`/`diff`/`push` skip ignored paths with common
  gitignore semantics (names, `dir/`, `*.ext`, `/anchored`, `!negation`) — so
  versioning a real project (e.g. a vite app) no longer bundles hundreds of MB
  of dependencies (the cause of the slow `status` and the
  `413 Payload Too Large` on `push`). Nested ignore files are a later
  refinement.
- **`lazythad` uses your default server.** With no argument it falls back to the
  CLI's saved default (`thaddeus use`), then to `http://localhost:4000` — so
  `thaddeus use --hosted` points the TUI at the hosted server too.
- **Release automation & distribution.** A `release.yml` workflow (on a `v*`
  tag) cross-builds the `thaddeus` CLI (bun `--compile`, every OS/arch from one
  runner) and the `lazythad` TUI (cargo, one native runner per target) and
  publishes a GitHub Release with the binaries + `SHA256SUMS`. An `install.sh`
  (`curl … | sh`) downloads both and sets up `PATH`. Both tools are also
  installable from npm (`npm i -g @thaddeus.run/cli @thaddeus.run/lazythad`) via
  launcher packages that fetch the prebuilt binary (postinstall, with a
  download-on-first-run fallback); npm publishing is gated on an `NPM_TOKEN`
  secret.

### Fixed

- **CLI output no longer truncates on Windows.** The entrypoint returned its
  exit code via `process.exit()`, which can cut off buffered stdout/stderr on
  terminals whose stdio is an async pipe (e.g. an IDE's integrated PowerShell) —
  so a `status`/`push` that printed its result appeared to "do nothing". It now
  sets `process.exitCode` and lets the process end naturally, flushing all
  output first.
- **`push` no longer fails on Windows with `EPERM` during commit.** The
  `FileBackend`'s atomic temp+rename now retries on a transient lock
  (`EPERM`/`EBUSY`/`EACCES`) — a virus scanner or the Windows Search indexer
  briefly holding the destination no longer aborts a write.

## [0.1.0-alpha] - 2026-07-08

The first pre-alpha: all eleven pillars, the untrusted server, the installable
CLI, and the lazythad TUI.

### Added

- `@thaddeus.run/identity` — self-owned `did:key` identity: sign/verify,
  anonymous seal/unseal.
- `@thaddeus.run/store` — encrypted, content-addressed objects with per-object
  capabilities (grant/revoke = key rotation). Pillar 01.
- `@thaddeus.run/store` — scheduled timed reveal ("the membrane", Pillar 02):
  `scheduleReveal`/`reveal` release an object's payload to a well-known public
  identity at time T via a withheld key-release. Payload only; metadata-gating
  deferred (see below). `@thaddeus.run/identity` gains `Identity.fromSeed`.
- `@thaddeus.run/log` — the operation log (Pillar 03): signed, CRDT-ordered `Op`
  records on a DAG; deterministic `(lamport, id)` ordering; `materialize`
  projects to a path→Ref tree by LWW per path using cleartext metadata only;
  zero-copy named views (`fork`/`view`); `append` peer-ingest converges
  order-independently; `conflicts` surfaces concurrent same-path ops; delete
  tombstones. Wires the **P02 metadata-gating seam**: an embargoed op publishes
  only an opaque ordering token; its metadata is sealed and released at T via
  the membrane.
- `@thaddeus.run/provenance` — the signed "why" layer (Pillar 04): a
  `Provenance` record bound to an `Op.id` carrying actor, actor_kind, intent,
  reasoning, task, and an optional **capability-gated prompt** (stored by
  reference — `prompt_ref = blake3(prompt)` plus a store `Ref` — so prompts with
  secrets never enter readable history). The signature covers the **full
  record** (hardening the brief's narrower `op‖intent‖task‖prompt_ref` subset),
  so `actor_kind`/`reasoning` cannot be forged on relay. `ProvenanceLog` renders
  each record `verified`/`unverified` and **keeps** invalid records (labelled,
  not rejected). Completes **P12** and closes the seeded north-star one-edit
  flow (5 pass / 0 todo).
- `@thaddeus.run/fs` — the virtual filesystem (Pillar 05): a copy-on-write
  `Workspace` over the operation log. `open` forks a **private, pinned** view
  (peer ops never shift it); `read`/`list`/`grep` project that view layered
  under an in-memory edit overlay; `write`/`rm` stage into the overlay; `commit`
  folds it into signed ops via `log.write`/`log.remove`; `fork()` branches a
  working copy in O(1). `read`/`grep` are **decryption-bounded** — you can only
  search what your identity can decrypt. The north-star's seeded edit now
  originates in a `Workspace` (5 pass / 0 todo).
- `@thaddeus.run/platform` — the platform (Pillar 06): named repos (scopes) with
  one-call `createRepo` and bare-push `open` (auto-vivify), each owning its own
  op-log + store so the `Workspace` opens over it unchanged. `Repo.land` is
  **landing-as-policy**: it dry-runs a merge on a throwaway view, runs a
  pluggable `LandPolicy`, and re-points the shared view **only on allow**
  (fail-closed). Ships `allowAll`, `blockOnConflict` (default), and
  `requireVerifiedProvenance` — the seam Pillar 10 fills. The north-star's
  seeded edit now lands into `main` under policy and is asserted mirror-servable
  (`store.verify` + `log.publicView`), closing the spine's `policy` and `mirror`
  stages (5 pass / 0 todo).
- `@thaddeus.run/reputation` — portable federated reputation (Pillar 07): the
  dual-signed `Contribution` record (`subj_sig` = the subject claims it,
  covering `(subject, repo, ref, kind, at)`; `host_sig` = an instance attests
  it, covering all six fields including the subject's signature).
  `verifyContribution` returns `{ authentic, attested }`, fail-soft — any holder
  of the record + dids verifies it alone, with no trust in any server.
  `ReputationLog` is an untrusted, keep-and-label aggregator whose `profile`
  partitions a subject's records into **attested** and **claimed** and counts
  the attested set `byKind` — reputation is the gathered, self-verifying record
  set, not a number. The north-star's landed op now mints a `'merge'`
  contribution honored on a second instance (6 pass / 0 todo).
- `@thaddeus.run/agent` — agents as first-class principals (Pillar 09): an
  operator-signed `Delegation` grants an agent `did:key` scoped, budgeted
  authority (`paths` globs, `maxChanges`, `maxSpend`), with the operator did
  derived from the signer so a change by the agent is verifiably attributed to
  its operator. `AgentRegistry` is an enforcement authority — it rejects forged
  grants (unlike the keep-and-label reputation log), holds a quarantine set, and
  meters each agent's changes/spend. `delegationPolicy(registry)` is a
  fail-closed `LandPolicy`: at `Repo.land` it rejects an op whose author is
  revoked, undelegated, out of path-scope, or over budget — substrate-enforced,
  read-only on the meter. Revocation = `registry.revoke` (quarantine) +
  `store.revoke` (key rotation, P01). The north-star now lands an agent's change
  under its delegation and quarantines it on revoke (7 pass / 0 todo).
- `@thaddeus.run/persist` + durable `Store`/`OpLog` — persistence: a pluggable
  `Backend` (key→bytes; `FileBackend` atomic temp+rename, `MemoryBackend`,
  `scoped`) defined in `@thaddeus.run/store`. `Store` and `OpLog` take an
  optional backend — durable mutations write-through (content-addressed
  `obj`/`op` write-once; `view`/`cap`/`current`/`pending`/`embargo` pointers);
  peer-ingest `append()` remains in-memory only until federation persistence
  lands (so the durable path covers local writes and re-points, not peer
  delivery). `MemoryStore.open` / `OpLog.load` rebuild the hot cache (torn blobs
  skipped), records are frozen on store, and **synchronous reads are unchanged**
  (no async ripple). `Platform.createDurable`/`openDurable` make a repo
  **survive a restart** (8 pass / 0 todo). Realizes the code.store hot/cold
  split and the deferred freeze-on-store immutability fix.
- `@thaddeus.run/server` — the untrusted API-first remote (Part VI): a
  `Bun.serve` HTTP server over the durable `Platform` that holds **no keys**,
  **verifies** what it ingests (`verifyOp`, content-address, `verifyCapability`)
  and **serves ciphertext**. Reads are a public mirror (`GET /repos`,
  `…/views/:view`, `…/pull`); writes are gated by a signed-request envelope
  (DID + timestamp + signature over `method‖path‖blake3(body)‖timestamp`)
  checked against the persisted repo **owner**. `push` ingests
  `{ops, objects, caps}` verify-don't-trust via new `Store.ingest` /
  `OpLog.ingest` (the durable peer-ingest seam); `land` (by explicit
  `fromHeads`) runs the fail-closed `LandPolicy` and re-points the view — all
  key-free. Stateless over the shared `Backend`: an HTTP clone round-trip (push
  → land → fresh-client clone + decrypt) survives a server restart.
- `@thaddeus.run/client` + `@thaddeus.run/cli` — the client SDK and the
  `thaddeus`/`thad` CLI. `Client` holds a self-owned `Identity` and drives the
  remote (`createRepo`/`clone`/`push`/`land`), signing every write and doing all
  crypto client-side; `clone` reads the view authority explicitly (now the
  complete owner-signed chain). The CLI is a git-like client over a `.thaddeus/`
  durable working copy: `init` (identity seed in `~/.config/thaddeus/`),
  `create`, `clone` (materializes files), `status`, `push` (commit → upload →
  land into `main`), `land`. The product is now **Thaddeus** (the working name
  "Strata" is retired; a repo-wide doc rename follows).
- `thaddeus serve` + atomic pull — run a durable server in one command
  (`thaddeus serve [--port] [--data]`, over a `FileBackend`), and `GET /pull`
  returns view authority and the bundle in one response so `Client.clone` is a
  single race-free request. THA-20 replaces the original unsigned `heads` field
  with `{ view, head, chain, …bundle }`. The product name **Thaddeus** replaces
  the working name "Strata" in forward-facing docs.
- Multi-writer operation upload — a repo owner grants scoped push to other DIDs
  and agents via owner-signed P09 `Delegation`s over the wire (`thaddeus grant`/
  `revoke`/`grants`; `POST /grants`, `POST /revoke`, `GET /grants`). The server
  holds a **durable per-repo `AgentRegistry`** (grants/meter/revocations rebuilt
  from the backend), accepts delegate-authored operation uploads, and enforces
  `delegationPolicy` per incoming op when the owner signs a land—paths and
  `maxChanges` (the owner is exempt; fail-closed; revocation terminal). THA-20
  makes shared branch creation and landing authority owner-only. `maxSpend` is
  carried but not yet metered (no cost model).
- `@thaddeus.run/review` — review as policy, proof, and reputation (Pillar 10):
  merge becomes a function of pluggable `LandPolicy` gates rather than one human
  reading a diff — a `requireReputationTier` gate (a landing must clear a
  reputation floor), a `requirePassingChecks` test/proof gate, and a standing
  human **veto** (`blockOnVeto` + the `Veto`/`VetoLog` records): retiring the
  mandatory diff review must not retire the veto. (Positive approval-required
  gate and a server-side review queue are deferred.)
- `@thaddeus.run/graph` — the semantic graph (Pillar 08): a `SymbolGraph` over a
  P05 `Workspace` projects symbols, definitions, references, and call edges from
  decryptable text — **decryption-bounded for free** (you only see the meaning
  of code you can decrypt). Code is addressed by a stable `Symbol.id` (minted
  once at birth, retained across renames by a `SymbolLedger`), and **rename is a
  first-class operation**: one signed `SymbolOp` rendered across the definition
  and every reference (the N text ops are its rendering), not a thousand-line
  find-and-replace. Extraction is one heuristic language behind a rigid
  `Extractor` seam (a real tree-sitter/LSP parser drops in there); text stays
  the universal fallback. A stale rename (the symbol moved under you) is
  rejected. The north-star now renames a symbol as one signed op with a
  provenance "why" (9 pass / 0 todo).
- `@thaddeus.run/log` — a signed **wall-clock timestamp** on `Op` (Pillar 03
  extension, `op.at`, ISO-8601 UTC). Covered by the op signature
  (tamper-evident, domain tag bumped to `thaddeus.log.op.v2`) and stamped by
  `OpLog.write`/`remove` (a caller may pin `at` for deterministic tests;
  otherwise the current wall-clock). It is **descriptive metadata only** —
  ordering and convergence remain `lamport` + the DAG, so clock skew can never
  break the merge. This is the field the P11 time-window queries need ("all code
  an untrusted agent touched in the last hour").
- `@thaddeus.run/query` — the live query surface (Pillar 11, **query slice**): a
  read-only `CodeDB` that **joins** the four first-class dimensions the
  substrate already stores — the semantic graph (P08), operation-log history
  with wall-clock time (P03), provenance (P04), and capabilities (P01) — into
  cross-cutting answers Git/GitHub cannot give: `why(opId)` (the signed
  `--why` + verification), `touchedSince`/`touchedBetween` (time-window),
  `by(did, window?)` (per-principal), `callers(symbolId)` (who-calls + defs),
  and `references(name)`. No new signed records; the graph half is
  decryption-bounded (inherited from the `Workspace` the `SymbolGraph` was built
  over). The north-star now queries the landed rename (`--why` + a caller
  lookup + a time-window). Subscriptions that fire on semantic events (P11
  Slice 2) and policy as standing queries (P11 Slice 3) followed — see below.
- `@thaddeus.run/watch` — live semantic subscriptions (Pillar 11,
  **subscriptions slice**): `SemanticWatcher.over(graph)` captures a baseline
  snapshot; `poll()` re-derives the semantic graph, **diffs** it against the
  baseline, and emits `SemanticEvent`s (`defined`/`removed`/`renamed`/`moved`/
  `references-changed`), dispatching each to the standing `Subscription`s whose
  `{ symbol?, kinds? }` filter it matches. Triggers fire on _meaning_ — "tell me
  when this symbol is renamed / a reference is added" — not on file paths; the
  detection inherits the graph's decryption boundary. Pull-based (events surface
  on `poll()`, reentrancy-safe); a push/webhook transport and incremental
  (non-full-re-derive) diffing are deferred. The north-star now fires a
  subscription on a rename.
- `@thaddeus.run/platform` — policy as standing queries (Pillar 11, **Slice
  3**): `standingQuery` and `restrictPaths` `LandPolicy`s alongside the P06/P10
  gates. A standing query expresses an invariant as a predicate over the
  proposed change and the substrate enforces it **as changes converge** at land
  — not a CI script that runs late. `restrictPaths` is the manifesto's headline
  — "no untrusted agent may modify auth code": reject a landing whose op touches
  a protected path (glob) unless its author is in the `allow` set (fail-closed
  on a `..` traversal path; misconfiguration rejected at construction). The
  north-star now rejects a stranger's landing to `src/auth/**` while allowing
  the owner's. **With this, all three Pillar 11 slices — query, subscriptions,
  standing-query policy — are complete.**
- **The meaning layers now travel the wire, durably.** Beyond the code (P01
  objects, P03 ops) and the signed "why" (P04, the template), the substrate's
  full meaning now persists and transmits: the standing human **veto** (P10), a
  server-wide **reputation** of attested contributions (P07), and the signed
  **semantic-graph ops** (P08). Each log gained the same four-part seam — a
  durable `Backend` (write-through under a content-addressed key + a static
  `load` that skips torn records), an optional array on the wire `Bundle` (or
  the land body, for reputation claims), a per-repo single-flight server cache
  that ingests on push and returns on pull, and client/CLI verbs. The server can
  now **attest**: given an optional `host` identity it co-signs a client's
  reputation claim on land (minting a host-vouched `'merge'`), and
  `--min-merges` gates a land on that durable, server-wide reputation. New CLI
  verbs: `veto`/`vetoes`, `reputation`, `serve --host`/`--min-merges`, and
  `rename`/`history` (a signed `SymbolOp` that rewrites the code and travels to
  a fresh clone). Restart proofs for each layer: a pushed veto still blocks a
  land, an attested merge still counts, a rename's `SymbolOp` still serves — all
  across a new `createServer` over the same durable dir. The server now
  carries + persists the whole substrate (code + why + veto + reputation +
  symbol-ops), optionally attesting.
- **`@thaddeus.run/cli` — a real, installable tool.** `bun build --compile`
  (moon task `cli:compile`) emits a self-contained `thaddeus` executable that
  needs no Bun at runtime — output to `release/` (gitignored, never in the npm
  tarball); cross-platform binaries via `--target`. New surface: `--version`
  (read from `package.json` at build time), structured per-command help
  (`thaddeus help <cmd>` / `<cmd> --help`), `whoami`, `thaddeus diff` (an LCS
  line diff of the working tree vs base, or `--staged` for committed-but-
  unpublished), and `log --since/--until` filtering on the signed `op.at`. A
  `--json` mode on the read verbs (`status`, `diff`, `log`, `why`, `vetoes`,
  `grants`, `reputation`, `whoami`) makes the CLI scriptable / TUI-ready. A
  smoke test compiles the binary and runs `--version`/`--help`. Publish-metadata
  pass across `@thaddeus.run/*` (dropped the retired `strata` keyword,
  de-Strata'd two descriptions). Still deferred: multiple remotes and a
  per-platform release matrix (the commands are documented in `cli:compile`).
- **`lazythad` — a Rust/ratatui terminal UI.** A lazygit-style browser for
  Thaddeus (a standalone Cargo crate at `lazythad/`, toolchain pinned in
  `.prototools`, its own CI job). Because reads are a public mirror, it holds no
  keys and does no decryption: three panes (repos · op log · detail) show the op
  log newest-first with a ⛔ marker for a vetoed op, the signed why, veto
  claims, and — over an overlay — a DID's reputation, all over
  `GET /repos`/`…/pull`/`/reputation/:did`. Keyboard-driven (`j`/`k`, `Tab`,
  `Enter`, `r`, `R`, `q`), plus a headless `--dump` text mode and
  `--version`/`--help`. Read-mostly; write actions (`land`, `veto`) need the
  ed25519 signed-request envelope in Rust and are a fast-follow.

### Changed

- Re-scoped packages `@thaddeus/*` → `@thaddeus.run/*`; renamed the `core`
  placeholder package to `store`.
- Completed the repo-wide **Strata → Thaddeus** rename in forward-facing copy
  (docs, specs, package READMEs/comments, apps), retiring the working name
  everywhere except the sentences that record the retirement itself.

## Deferred — known gaps we owe (tracking note, not shipped)

> A side ledger of everything intentionally left out, so nothing gets lost.
> Three buckets: **scope-cut** (a later pillar/release, no unknowns),
> **research** (blocked on an open/hard problem — the things we must eventually
> do _well_, not just at all), and **honest limitations** of what currently
> ships. Items move up into a release section above when they land. Open items
> tracked on a GitHub milestone are folded into the **active pipeline** under
> `[Unreleased]` above (P11–P14).
>
> **Security debt (highest priority — P11/P12, checked 2026-09-11).** Surfaced
> by the 2026-07-12 audit (<https://4xibq00df3aj.postplan.dev/>). Signed heads
> (#73) and bounded request bodies (#75) now ship. Remaining: (1) `blockOnVeto`
> is called with no reviewer allowlist, so any writer can mount a durable
> land-blocking veto DoS (#77); and (2) `maxSpend` is recorded as a hard-coded
> 0, so the advertised budget is a no-op (#78). Close these before inviting
> external contributors or going multi-node.

### Research — open/hard problems (the "do it great" list)

- **Trustless timed reveal (P02).** The planned membrane relies on a trusted
  holder pre-computing the key-release and withholding it until T; a dishonest
  store could release early. A genuinely trustless unattended embargo needs
  time-lock crypto (VDF / time-lock puzzle). Deferred — out of spike scope.
- **Convergence over sealed metadata (P02/P03).** The metadata-gating _seam_
  shipped: an embargoed op publishes only an opaque ordering token and seals its
  metadata until T (`@thaddeus.run/log`). Still open: how peers who cannot read
  an embargoed op's metadata do content-aware placement during the embargo —
  fast CRDT convergence wants cleartext metadata, a real embargo wants it sealed
  (brief, Part VI frontier).
- **Key recovery / escrow / threshold / device-subkeys (P01).** The brief's
  named landmine. v1 is single-keypair, no recovery: lose the key, lose the
  data.
- **Rust hot-path reimplementation.** Move an interior to Rust (→ WASM/NAPI)
  behind the wire-format seam only when a _measured_ hot path demands it —
  likely P03 (op-log/CRDT) and P08 (semantic graph). Never pre-optimize the
  spike.
- **Record deep immutability (P03/P04).** `Op.sig` and `Provenance.sig` are
  `Uint8Array`s (and `Provenance.prompt` is an object reference); the record
  fields are `readonly` but the arrays/objects are not deep-frozen, so a
  same-process caller holding a stored record could mutate it in place
  (`forOp(id)[0].sig[0] = 255`). Real peer ingestion deserializes fresh values,
  so the wire path is safe; this is a substrate-wide in-memory-spike posture, to
  be addressed uniformly (freeze-on-store / immutable wire encoding at the store
  boundary) rather than piecemeal per package. (Provenance `verify` is
  signature-checked on read, so a mutated record renders `unverified` rather
  than silently trusted.) Freeze-on-store now ships at the persistence boundary
  (EncryptedObject/Op frozen on store + decoded fresh on load); the
  `Uint8Array`-index caveat remains, and a fully immutable wire encoding is
  still the end state.
- **Throughput envelope at scale (P06).** The brief's platform numbers —
  code.store's ~9M repos/30d, ~15K repos/min for 3h, zero downtime on an
  in-memory, horizontally-scaled, API-first engine — are an existence proof to
  _reproduce_, not load the spike generates or tests. P06 builds the API _shape_
  that envelope proves (one-call `createRepo`, bare-push scope creation);
  matching the load is a real "do it great" target, deferred.

### Scope-cut — planned for a later pillar/release (no open unknowns)

- **P03 content merge** — 3-way text/content merge for concurrent same-path ops;
  today LWW picks a deterministic winner and `conflicts()` surfaces the rest.
- **Multi-language / real parser (P08→research)** — the `HeuristicExtractor`
  recognizes one dialect (`fn <name>(` defs, `<name>(` calls) with no scope,
  shadowing, or types; a real tree-sitter/LSP parser per language drops in
  behind the `Extractor` seam (aligns with the "Rust hot-path reimplementation …
  likely P03 and P08" research entry). Text is the universal fallback.
- **Type edges & structural ops beyond rename (P08)** — `Edge` ships
  `calls`/`references` only; `change-signature`/`move-definition`/
  `extract-function` share the `SymbolOp` record shape but are not built.
- **Whole-program call graph (P08)** — `callersOf` is best-effort within the
  decryptable, single-language view; no cross-language whole-program resolution.
- **Per-symbol capability scope (P08 × P01/P02)** — the brief's "hide one
  function inside a public file"; capability-scoping at symbol granularity is a
  later integration pass.
- **`SymbolOp` durability / federation (P08) — shipped.** `SymbolOpLog` now
  persists write-through under a content-addressed `symop/` key and ingests over
  the wire (a rename's `SymbolOp` travels to a clone and survives a restart). A
  peer — fresh or already serving reads — restores stable ids from verified
  rename chains that unambiguously match its projected definitions; claims that
  cannot apply yet (contended targets, unlanded renames, ambiguous or
  search-budget-exceeding routes) keep their targets provisional and retry on
  later synchronization instead of minting fresh identities. `thaddeus rename`
  hydrates from the durable `SymbolOp` log before resolving, so chained renames
  across separate invocations stay one identity under the birth id. Still
  deferred: an explicit causal sequence/base chain for resolving divergent or
  non-causal histories that cannot be matched unambiguously (spec §11).
- **Structural conflict-as-function (P08→P10)** — only staleness (`from`
  mismatch) is checked; real "conflict iff a contract broke" (signature
  compatibility across callers) is P10 territory.
- **Repository-as-capability-scoped-slice (P05)** — the repo dissolution half of
  Pillar 03's "branches and the repository dissolve."
- **Vector/interval clocks** — Lamport + DAG suffice for the spike's ordering.
- **P11 live database** — the last unbuilt pillar (Tier 4): a live, subscribable
  code database over P08's semantic read model (triggers that fire on meaning,
  the `--why` history query surface).
- **Rich review/reputation merge policy (P06→P10) — shipped** as
  `@thaddeus.run/review` (P10): the reputation-tier gate, the test/proof gate,
  and the standing human veto over the `LandProposal → LandDecision` seam. Still
  deferred: the positive approval-required gate and a server-side review queue.
- **`sync()` of the pinned base (P05).** A workspace's base does not advance to
  absorb newer source-view heads; the lifecycle this release is open → edit →
  commit → discard.
- **Discoverability-as-query (P06→P08/P11) — shipped.** The P03 prerequisite
  (signed `op.at`) and the **query surface** both landed: `@thaddeus.run/query`
  `CodeDB` joins the timestamp, the semantic graph (P08), provenance (P04), and
  capabilities into answerable cross-cutting questions. What remains for a full
  Pillar 11 is Slice 2 (subscriptions that fire on semantic events) and Slice 3
  (policy as standing queries) — see below.
- **P11 cross-cutting deferrals.** All three Pillar 11 slices — query,
  subscriptions, standing-query policy — shipped; what remains is depth, not
  breadth: a push/webhook transport and incremental (non-full-re-derive) diffing
  for subscriptions; `signature-changed` detection and symbol-level standing
  queries (both need a real parser / the graph over the proposed state, not the
  heuristic extractor and paths); and for the query surface, incremental/indexed
  derivation (millisecond scale), a durable query store, and behavioral-diff
  across full history (present-state only today).
- **Typed Release objects (P06).** A signed
  `Release { tag, at, signed_by, commits, artifacts }` record and its rendered
  page — a clean follow-on slice. Landing-as-policy already delivers "a release
  is a policy event" in miniature; the typed record is deferred.
- **Mirror / peer transport & federation (P06→P07).** This release asserts the
  _mirror property_ — a landed op is ciphertext a mirror can serve via
  `OpLog.publicView` — but ships no network transport, peer pull/push, or
  instance federation. Serving views/ops between instances is
  platform/federation territory, deferred.
- **3-way content merge (P03/P05).** Concurrent same-path edits resolve by LWW
  and surface via `OpLog.conflicts()`; the FS adds no content merge.
- **`mv` / rename (P05→P08).** Path-level move is `rm` + `write`; semantic
  rename is the symbol-level op of Pillar 08.
- **Workspace-view GC and a grep index (P05).** Private views accumulate in the
  log's view map; `grep` is a linear scan. Both are spike non-goals.
- **Reputation accrual / outcomes (P04→P09).** The trust rule's second clause —
  invalid provenance "never counts toward an agent's reputation" — needs the
  reputation/outcomes machinery that does not yet exist. P04 ships the
  `verified`/`unverified` label only; accrual is Pillar 09.
- **Delegation / attestation (P04→P09).** P04 verifies that _some_ did:key
  signed and bound an op id (actor may differ from op.author), but not that an
  agent was authorized to act _for_ a principal. Authorization semantics are
  Pillar 09.
- **`--why` query surface (P04→P06/P11).** Querying provenance across history is
  a later pillar; P04 renders the why only in its demo.
- **Prompt-cap grant/revoke wiring (P04).** Storing the prompt capability-gated
  is built; granting it to reviewers and revoking a "why" reuse
  `store.grant`/`revoke` but are not wired in this release.
- **Unverified-record spam control (P04).** Keep-and-label lets a peer attach
  unlimited unsigned claims to an op id; rate-limiting/scoping is out of spike
  scope.
- **Git gateway** — emit a Git history (commits/blobs/branches) for
  compatibility.
- **Release / event triggers for reveal** — only `timestamp` + `manual` planned
  for the P02 spike; `release(tag)` and `event` triggers come later.
- **Persistence backends (Store + OpLog) — shipped** as `@thaddeus.run/persist`
  (filesystem + in-memory). **Signed-record-log persistence** now ships too:
  provenance (P04), veto (P10), reputation (P07), and symbol-ops (P08) all write
  through their backend and reload; the agent registry was already durable.
  Still deferred: **SQLite/S3 backends**, **compaction/GC**, and **multi-process
  concurrency/locking/WAL** (durable, not concurrent). **Planned next: an
  S3-compatible `Backend`** (AWS S3 / Cloudflare R2 / MinIO) so the server's
  state moves off local disk — the portability + scale lever that lets the same
  container run against any object store and behind multiple replicas.
- **Server / network API — shipped** as `@thaddeus.run/server` (single node).
  Still deferred: **multi-node concurrency** (optimistic-concurrency on the
  `land` re-point + the `scope()` delimiter-encode), a **grant list / richer
  ACLs** (delegates have scoped upload while shared heads remain owner-only),
  durable cross-restart request nonces, **TLS / deployment**, and **incremental
  pull / pagination**.
- **Client SDK + CLI — shipped** as `@thaddeus.run/client` + `@thaddeus.run/cli`
  (owner-signed shared heads, delegated operation upload, online full-set sync).
  Still deferred: incremental/offline sync, conflict-resolution UX, and richer
  owner review/handoff for delegate head IDs.
- **Git gateway** — emit a Git history (commits/blobs/branches) for
  compatibility, over the durable/served substrate. The optional on-ramp, later.
- **Reputation network transport / federation wire (P07→later) — shipped.** The
  server holds a durable, server-wide `ReputationLog`; a client ships a
  subject-signed contribution claim in the land body and an attesting `host`
  co-signs it on land, minting a host-vouched merge that survives a restart and
  gates a land via `--min-merges`. Still deferred: cross-INSTANCE federation
  (honoring another host's records over a peer wire) and a host allowlist /
  web-of-trust.
- **Two-party co-sign handshake (P07→later).** `signContribution` holds both the
  subject and host keys; the protocol by which a host proposes a record and the
  subject co-signs over the wire is deferred.
- **Reputation scoring / tiers (P07→P09/P10).** `profile` yields the attested
  set and per-kind counts; a derived score or trust tier a merge policy (P10) or
  agent gate (P09) would consume is deferred.
- **Auto-minting contributions from landings (P07) — shipped.** An attesting
  server mints a host-vouched `'merge'` for each landed op whose author pushed a
  matching claim (it checks `subject === op.author`). The reputation package
  stays decoupled (depends only on `identity` + `store`); the land→mint wiring
  lives in the server.
- **Contribution revocation, host allowlist / web-of-trust (P07).** No signed
  retraction; the spike treats every valid `host_sig` as attestation rather than
  distinguishing instances a verifier recognizes.
- **Agent reputation score / tiers (P09→P10).** P07 supplies the attested
  contribution records; the derived score that grants autonomy ("a
  high-reputation agent's change merges under policy") is Pillar 10's
  merge-policy input.
- **Agent economy / paid attestation (P09→later).** A priced third-party
  verification verdict that travels with a change, and any payment rail.
- **Per-symbol capability scope (P09→P08).** `Delegation.paths` is path-glob
  only; per-symbol scope needs the semantic graph.
- **Per-hour rate windowing & time-expiry (P09→later).** `maxChanges` is a
  lifetime count cap; per-hour rate and `not_after` delegation expiry need
  wall-clock. Sub-delegation chains are also deferred.

### Honest limitations of what currently ships (P01)

- **Revocation cannot un-read.** Rotation stops _future_ decryption of the
  re-keyed object; it cannot recall plaintext already read, and an offline
  grantee keeps the old key until re-sync.
- **No key recovery.** Single keypair by design for v1.
- **In-memory only**, single process — not durable, not concurrency-safe.
- **Third-party crypto/throughput claims** in the brief are targets to
  reproduce, not independently verified here.
