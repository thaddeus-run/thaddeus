// The one-screen command overview (bare `thaddeus`, `help`, `--help`).
export const USAGE = `thaddeus — the Thaddeus CLI

  thaddeus <command> [args]     run 'thaddeus help <command>' for details

Working tree
  identity init [--force]      create or explicitly rotate your identity
  init <name> [--server URL]   adopt the current directory as a repository
  whoami                        print the current identity's DID
  use    [<url>] [--hosted]     set (or show) your default server
  create <repo> [--server URL]  create a repo on a server
  clone  <repo> [dir] [--server URL] [--owner DID]
                                clone a repo to a working tree
  repos  [--mine]               list server repos (--mine = owned by you)
  delete <repo> --yes           delete a repo you own (irreversible)
  pull [--bootstrap-head]       fetch verified landed changes into this copy
  watch  [symbol]               stream remote semantic changes without pulling files
  branch [<name>]               list branches, or owner-create one here
  folder pull|checkpoint         sync selected workspace files with a local folder
  workspace <branch> [dir]      open a branch as its own working copy (COW)
  status                        show working-tree changes
  show   [--view B] [path...]   inspect a committed view without touching files
  diff   [--staged] [path...]   show line diffs or compare branches and tags
  push   [-m "<why>"] [--actor-kind kind]  commit + upload; owner-sign the shared head
  land   [<branch>] [--dry-run] owner-land commits or a branch under policy

History & meaning
  git import|export <repo> DIR    move branch history between Git and Thaddeus
  log    [--path P] [--since D] [--until D]  local history with the why per change
  next   <tag>                    show the first changes after a release
  query  <kind> ...               query why, history, callers, and references
  why    <op>                     alias for 'query why <op>'
  reviewer grant|list|revoke      manage scoped review authority
  veto   <op> [-m "<reason>"] [--grant id]  veto an operation
  veto withdraw <veto-id>         withdraw a veto
  vetoes <op>                     list the standing vetoes on one op
  bisect <workspace> --run NAME --credential FILE  investigate exact snapshots
  revert <workspace> VERSION HEAD --retry ID --credential FILE  stage an inverse
  conflicts <workspace> [path] --credential <file>  inspect a base update
  edit-targets <workspace> <path> --credential <file>  save targets and revision as JSON
  rename <old> <new>             rename a workspace symbol with --at, or a legacy symbol
  edit-function <symbol> <file>  replace a workspace function body or declaration
  history <symbol>                a symbol's signed rename chain
  release <tag>                   sign immutable server-history metadata
  releases [tag]                  list releases or show one

Access & trust
  verify <repo> [--checkpoint FILE]  check signed history against independent receipts
  grant  <did> [--paths a,b] [--max-changes N] [--max-spend N] [--not-before ISO] [--not-after ISO]  grant push to a DID/agent
  revoke <did>                                  revoke a grant and rotate keys
  grants [did]                                  list active grants or inspect one delegate budget
  policy [set|clear]                            show or select repo land policy
  reputation <did>|export|import                inspect or move reputation
  schedule-reveal <path> --at <ISO>             make committed content public later
  reveal <path>                                 trigger a due public reveal now

Hub
  hub login|logout|migrate|status|rollback  move a repository into a hub

Agents
  hub agent <org>/<repo> --out <file>  write an agent's credential file (--renew it)
  mcp --credential <file>       serve workspace tools to a coding agent over MCP

Support
  triage [--agent claude|codex]   hand a broken setup to your own coding agent
  update [--channel release|nightly] [--check]  install the newest thaddeus build

Server
  serve  [--port N] [--data DIR | --s3 s3://BUCKET/PREFIX] [--attestation-aws-kms-key-arn ARN]  run a server
  portable provision|export|import|verify|rollback  move a repository between local trusted hosts
  store-copy --from DIR|s3://... --to DIR|s3://...  move a stopped server's store
  store-inventory --store DIR|s3://... [--out FILE]  list every record with its checksum
  store-verify --store DIR|s3://... --against DIR|s3://...|FILE  compare a store with another or an inventory

Global flags
  --version, -v                 print the version
  --help,    -h                 print help (per command when after a command)
  --json                        print one JSON value on stdout, for every command
                                (JSON Lines for watch, serve, hub login and hub
                                migrate); errors carry a stable code. See
                                docs/cli-json.md

Hosted server (optional)
  There is an official server at https://ams1.thaddeus.run. It is never set for
  you — opt in with 'thaddeus use --hosted', or point at your own with
  'thaddeus use <url>' (or per command, 'init/create/clone --server <url>').`;

// Per-command detailed help, shown by `thaddeus <cmd> --help` or
// `thaddeus help <cmd>`. Each entry is a self-contained usage block.
export const HELP: Record<string, string> = {
  folder: `thaddeus folder pull <workspace> <dir> [path...] --credential <file> [--revision <id>] [--json]
thaddeus folder checkpoint <workspace> <dir> <name> --credential <file> [--json]
  Start in an empty directory. Select exact files, 'src/**' or '**' for all readable files.
  Pull again to resume, refresh or add paths. --revision requires that readable tree.
  Checkpoint saves selected local changes only if the workspace has not moved.
  Keep credentials outside the folder. Run one command at a time.`,
  git: `thaddeus git import <repo> <git-dir> [--server URL] [--json]
  thaddeus git export <repo> <new-dir> [--server URL] [--json]

  Run as the owner. Use 'thaddeus create <repo>' first. Import reads local
  branches of a complete SHA-1 repository. Commit metadata, including email
  and messages, is visible to the server. File bytes stay encrypted.
  Retry with the same branches after interruption. Export writes a new bare
  Git repository from published history. See docs/git.md for limits.`,

  portable: `thaddeus portable provision <tenant>/<repo> --host DIR --owner DID
  thaddeus portable export <tenant>/<repo> --host DIR --to SERVICE_DID --out FILE
  thaddeus portable import <tenant>/<repo> --host DIR --from SERVICE_DID --in FILE
  thaddeus portable verify <tenant>/<repo> --host DIR --from SERVICE_DID
  thaddeus portable rollback <tenant>/<repo> --host DIR --yes

  Stop both local trusted hosts first. DIR holds service.key, root.key and
  the FileBackend under state/. Use only on a trusted local machine.
  Provision creates keys in an empty directory and grants the owner read,
  edit and integrate. It prints the service DID. Check both DIDs independently.
  Run export and import as the original owner. Only the named destination
  can open the archive. Resume an interrupted import with the same command.
  Verify checks the stored copy. Rollback withdraws it and keeps audit evidence.
  Recreate memberships, agent credentials, workspace shares and landing rules
  separately. Original signatures and checkpoint records stay historical.`,

  identity: `thaddeus identity init [--force] [--json]

  Create a self-owned identity (a did:key) under the config home. No server or
  repository is needed. Re-running prints the existing DID. --force explicitly
  replaces it with a fresh identity. Use 'thaddeus whoami' to read your DID.
  Identity setup was previously 'thaddeus init' without a repository name.`,

  init: `thaddeus init <name> [--server <url>] [--json]

  Adopt the current directory without moving or overwriting its files. First
  create your identity with 'thaddeus identity init'. Choose --server or a saved
  default from 'thaddeus use'. No hosted server is chosen automatically.
  Creates an empty signed remote and local working-copy metadata. Existing files
  remain uncommitted; review 'thaddeus status', then 'thaddeus push'.

  Uses the root .thaddeusignore, or seeds it once from the root .gitignore.
  Without either, only built-in exclusions apply. .git/.thaddeus metadata and
  node_modules directories are excluded. No implicit .env exclusion is added.
  Empty directories, symlinks and special files stay on disk but are not tracked.

  Repeating init for the same repository is harmless. Nested working copies,
  conflicting local state and existing remote names are refused. A failed remote
  create may leave an empty remote; rerun the exact command to recover it using
  the saved attempt. Changed remote state requires cloning elsewhere.
  Bare init and init --force no longer create or rotate an identity.`,

  whoami: `thaddeus whoami [--json]

  Print the current identity's DID (the key every write is signed with).`,

  use: `thaddeus use [<url>] [--hosted] [--clear] [--json]

  Set your default server — the one init/create/clone use when you don't pass one.
  With no argument, print the current default. --hosted sets the official server
  (https://ams1.thaddeus.run); --clear removes the default. The server is always
  your explicit choice — nothing is pre-filled.`,

  hub: `thaddeus hub login [url] [--json]
thaddeus hub logout [--json]
thaddeus hub migrate <server-url> <source-repo> --to <org>/<repo> [--json]
thaddeus hub status <org>/<repo> [--json]
thaddeus hub rollback <org>/<repo> [--yes] [--json]
thaddeus hub agent <org>/<repo> --out <file> [--scope read,edit] [--paths a,b]
                   [--symbols id,... --at targets.json]
                   [--except a,b] [--ttl 15m] [--force] [--json]
thaddeus hub agent --renew <file> [--ttl 15m] [--json]

  Move a repository you own from a keyless server into an organization on a
  hub, such as ThadHub, and withdraw it again, and give agents credentials to
  work in a repository there with no checkout.

  login links this machine's key to your hub account. It prints a code to
  enter in the browser and waits until you approve it. The URL defaults to
  https://hub.thaddeus.run and must use https, except on localhost or
  127.0.0.1. The link is saved in ~/.config/thaddeus/hub.json. logout deletes
  that file and keeps your identity; the hub keeps the key linked until you
  remove it there. With --json, login prints JSON Lines: the code to enter,
  then the link.

  migrate reads and verifies <source-repo> on <server-url>, signs your consent
  for the hub, uploads every file and cuts the repository over. Files are
  decrypted on this machine and sent to the hub, which stores them under its
  own keys. If it stops partway, run it again: it uploads only what the hub
  does not have yet. With --json, migrate prints JSON Lines: one per step of
  progress, then the result.

  status prints where a migration stands. rollback asks first (--yes skips
  the question; with --json it never asks and needs --yes), then withdraws
  the repository from the hub. The migration never changed the keyless
  source, so it is the only copy again. Both need a migrate to this hub from
  this machine first.

  agent makes a new agent key and writes it, with a session cut from your own
  grants in <org>/<repo>, to one credential file readable only by you. Give
  the file to the agent and serve it with 'thaddeus mcp --credential <file>'.
  --scope takes read, edit, review and integrate (default read,edit; integrate lets
  the agent land its own changes). --paths and --except narrow it to path
  patterns. --symbols restricts those paths to stable ids from the ready
  edit-targets result saved in --at. File reads and writes then fail.
  --ttl is at most 1h for an agent; the default is 15m. An existing
  file is refused unless --force. --renew <file> opens a new session for the
  same key, with the grants the service signed into the old one, and writes
  it into the same file, so the agent goes on in its workspaces. See
  docs/agent-guide.md.`,

  mcp: `thaddeus mcp --credential <file>

  Serve the remote workspace tools to a coding agent over the Model Context
  Protocol, on stdin and stdout, for one agent credential file from
  'thaddeus hub agent'. The tools are the workspace calls under their own
  names: session, create, list, get, files, changes, read, write, patch,
  edit-targets, query, members, share, checkpoint, checkpoints, propose, queue, approve and land.
  Each call is signed with the agent's key in the file. The file is read again when it
  changes, so a session renewed with 'thaddeus hub agent --renew' takes
  effect at the next call. stdout carries only JSON-RPC messages, in every
  mode; diagnostics and failures go to stderr. Add it to Claude Code with
  'claude mcp add thaddeus -- thaddeus mcp --credential /abs/path/file.json'.
  See docs/agent-guide.md.`,

  update: `thaddeus update [--channel release|nightly] [--check] [--json]

  Replace this thaddeus binary with the newest build on your update channel.
  release is the newest tagged release. nightly is the newest build of main.
  --channel saves your choice. By default, the binary stays on the channel
  it was built from. Switching from nightly to release installs the release
  even if it is older.
  --check prints the installed and newest versions without installing. Every
  download is checked against the release's SHA256SUMS before anything is
  replaced. An npm install prints the npm command to run instead.`,

  create: `thaddeus create <repo> [--server <url>] [--json]

  Create a repo you own on a server. The server is, in order: --server, else a
  leading https:// argument (create <url> <repo>), else your default
  ('thaddeus use'). You become its owner and sign the empty 'main' head.
  Delegates may upload signed operations, but only you can sign shared heads.`,

  verify: `thaddeus verify <repo> [--server URL] [--checkpoint FILE]... [--trust-host DID]... [--json]

  Fetch all published views into memory and check signed records without
  changing a checkout. Supply one trusted served-head receipt (JSON) per view,
  obtained independently or saved earlier with its owner and service keys
  authenticated. Each receipt also trusts its signer for attestations.
  Use --trust-host for additional trusted attesters.

  Without a checkpoint the command checks internal consistency and exits 1
  with unverifiable_host. The JSON report includes current receipts. Two
  clones from the same host cannot rule out unknown withheld commits.`,

  clone: `thaddeus clone <repo> [dir] [--server <url>] [--owner <did>] [--json]

  Clone <repo> into [dir] (defaults to the repo's last path segment) from a
  server resolved like 'create' (--server, else a leading https:// argument,
  else your default). The complete owner-signed head chain and exact operation
  closure are verified before anything is accepted. --owner checks an owner DID
  learned out of band; without it, the first valid owner is pinned on first use.`,

  repos: `thaddeus repos [--mine] [--server <url>] [--json]

  List the repos on a server (resolved like 'create': --server, else your
  default). --mine shows only repos your identity owns.`,

  delete: `thaddeus delete <repo> [--server <url>] --yes [--json]

  Delete a repo you own. Irreversible — there is no undo or GC yet — so --yes is
  required. The server rejects a delete from anyone but the repo's owner.`,

  pull: `thaddeus pull [--bootstrap-head] [--json]

  Verify the complete owner-signed head chain and exact operation closure, then
  fetch landed changes into this working copy and update files on disk. Refuses
  rollback, a conflicting history, withheld operations, a dirty tree, or local
  unpublished commits.

  --bootstrap-head migrates an unsigned legacy branch. It is owner-only, refuses
  an existing signed history, requires a clean/not-ahead copy, and signs this
  copy's saved base as version 0 before continuing with a normal verified pull.`,

  watch: `thaddeus watch [symbol] [--kind <event>]... [--interval <duration>] [--json]

  Stream semantic changes from this working copy's remote branch. The initial
  pull is a silent baseline. Events are defined, removed, renamed, moved, and
  references-changed; repeat --kind to filter them. An optional symbol may be a
  current name, stable id, or unique id prefix and keeps following renames.

  --interval accepts ms, s, or m (default 2s, minimum 100ms). --json emits one
  SemanticEvent per line (JSONL); diagnostics use stderr. The watcher uses an
  isolated in-memory mirror and never changes checked-out files, branch heads,
  saved base, config, or the durable local store. Run 'thaddeus pull' explicitly
  to update files. Ctrl-C exits cleanly.`,

  branch: `thaddeus branch [<name>] [--json]

  With no argument, list the repo's branches and mark this working copy's. With
  a name, the repository owner creates a branch at the current branch's heads.
  A branch is a name
  over a head-set (copy-on-write) — it copies ids, never files — so creating one
  adds no operations and needs no land policy. Open it in its own directory with
  'thaddeus workspace <name>'; land it back with 'thaddeus land <name>'.`,

  workspace: `thaddeus workspace <branch> [dir] [--json]

  Open <branch> as its OWN working copy in [dir] (default: a sibling of this
  working copy, named <copy>-<branch>, e.g. web-feature). Copy-on-write over the origin's object store: the new
  directory holds a config and your files, never a store copy — so working
  copies are cheap and unlimited, the same branch can be open in several at
  once, and nothing ever switches or hijacks an existing tree. There is no
  checkout. (The shared store is single-process: don't run two thaddeus
  commands over it at the same instant.)`,

  status: `thaddeus status [--json]

  Show working-tree changes against the base snapshot (added / modified /
  deleted) and how many commits are unpublished. Files your identity holds no
  decryption capability for are skipped and reported, not an error.`,

  show: `thaddeus show [--view <branch>] [--json] [path...]

  Inspect committed content without touching the working tree. With no --view,
  reads this working copy's current branch. With --view, fetches that remote
  branch into an internal read-only cache view, never into a real branch view.
  With no path, lists readable files. With paths, prints text content and
  reports binary files by size. Missing or unreadable requested paths exit 1.`,

  diff: `thaddeus diff [--staged] [path...] [--json]
thaddeus diff [--from <branch-or-tag>] [--to <branch-or-tag>] [path...] [--json]
thaddeus diff --tags --from <tag> --to <tag> [path...] [--json]

  Show a line-level diff of the working tree against the base snapshot. With
  [path...], limit the diff to those repo paths. --staged diffs the committed-
  but-unpublished ops against the last synced base instead of the disk.
  --from and --to look up each name on the server as a branch first, then
  as a signed release tag. Use --tags to force both names to be tags.
  An omitted side means the current local branch. Files unreadable on either
  side are skipped. --staged cannot be combined with --from or --to.`,

  push: `thaddeus push [-m "<why>"] [--actor-kind human|agent:<name>@<version>] [--no-land] [--json]

  Commit the working-tree diff, upload it, and land it on 'main'. -m attaches a
  signed provenance "why" to each uploaded op. --no-land uploads without
  landing. Shared heads require the repository owner's signature: a delegate's
  automatic landing stops after upload and prints the uploaded head IDs for the
  owner; it never claims the change was published.

  --actor-kind declares the explanation signer's kind and requires a nonblank -m.
  Omission keeps the human default, including for delegates. The signed label
  does not prove agent execution or grant authority. Retrying ahead operations
  with a new explanation appends claims; earlier claims and signatures remain.`,

  land: `thaddeus land [<branch>] [--dry-run] [--json]

  Owner-only. With no argument: sign and land your already-uploaded but unmerged
  commits onto the current branch, under server policy. With a branch: land THAT branch's
  ops into the branch you're on — this is not a 3-way merge and there is no
  merge ceremony; the ops were signed at commit, and landing is one owner-signed
  monotonic head update gated by policy (conflict, delegation scope, standing
  veto, any reputation floor). A blocked land persists no head update.
  --dry-run previews a branch land locally — incoming ops and conflicts — without
  requiring a clean tree, calling server land, re-pointing, or writing files.`,

  log: `thaddeus log [--path <path>] [--since <ISO>] [--until <ISO>] [--json]

  Show the current local branch's history newest-first. --path matches one
  exact repository-relative path, including deletions. Each op shows its
  signed why and a ⛔ if vetoed. A why whose signature does not check out is shown
  quoted, after [unverified]. --since/--until filter by the op's signed timestamp
  (op.at), inclusive, compared as instants (any ISO 8601 form, e.g.
  2026-07-01 or 2026-07-01T12:00:00+02:00). With --path, --until YYYY-MM-DD
  includes the full UTC day. Without --path it still means midnight UTC.`,

  next: `thaddeus next <tag> [--json]

  Show the first operations after a signed release on its remote branch.
  Each row gives the operation id, time, path and author. Deletions are marked.
  Concurrent children can give multiple rows. At the tip, prints "no matches"
  or [] with --json. This command leaves the working copy unchanged.`,

  why: `thaddeus why <op> [--json]

  Compatibility alias for 'thaddeus query why <op>'. Show the signed provenance
  for one op on the current branch (resolved by id prefix), each record labelled
  [verified] or [unverified].`,

  query: `thaddeus query why <op> [--json]
thaddeus query touched-since <ISO> [--json]
thaddeus query by <did> [--since <ISO>] [--until <ISO>] [--json]
thaddeus query callers <symbol> [--json]
thaddeus query references <name> [--json]

  Interrogate the current working copy's committed branch through CodeDB. The
  command is local and read-only: it does not pull, commit, or include dirty disk
  edits. History queries are current-branch-only and newest-first; time bounds
  are inclusive ISO-8601 instants. callers accepts a current name, full symbol
  id, or unique id prefix. references accepts a current symbol name. Semantic
  answers include only content your identity can decrypt.`,

  'schedule-reveal': `thaddeus schedule-reveal <path> --at <ISO> [--json]

  Schedule one committed file's content for public release. The client wraps
  its content key to the well-known public identity and sends that signed,
  future-dated capability; the server persists it outside normal pull responses
  and promotes it automatically when its clock reaches --at. Because the public
  identity is well-known, this trusts the host not to release the file early.
  Owner-only.

  This reveals file content, not hidden history: paths and operation metadata
  are already public on the ciphertext mirror. Dirty disk edits are ignored.`,

  reveal: `thaddeus reveal <path> [--json]

  Manually trigger a scheduled reveal for one committed file. The server uses
  its own trusted clock, so calling this early leaves the content private.
  Normal servers also scan for due reveals automatically. Owner-only.`,

  reviewer: `thaddeus reviewer grant <did> --paths a,b [--max-vetoes-per-hour N] [--max-active-vetoes N] [--json]
  thaddeus reviewer list [--json]
  thaddeus reviewer revoke <grant-id> [-m reason] [--json]

  The owner grants scoped review authority. Defaults are 60 vetoes/hour and 256
  active vetoes. Scopes accept exact paths, prefix/**, or **. Review authority
  does not grant write access, read access, or decryption keys.`,
  veto: `thaddeus veto <op> [-m "<reason>"] [--grant id] [--json]
  thaddeus veto withdraw <veto-id> [-m reason] [--json]

  Lodge a standing veto on an op (resolved by id prefix). Active review authority blocks
  any subsequent land of that op. Requires repository owner authority or an active
  reviewer grant whose scope covers the operation.`,

  vetoes: `thaddeus vetoes <op> [--json]

  List veto IDs, signature validity, and lifecycle for an op resolved by prefix.
  Offline log and vetoes show last-synced review state; pull refreshes history.`,

  bisect: `thaddeus bisect <workspace> --credential FILE --run NAME [--from VERSION]
    [--at POINT] [--json] [-- COMMAND [ARG...]]

  List signed heads and named checkpoints on a standalone trusted service.
  Use your own workspace with full read and edit access. With a command, test
  one point locally in a temporary directory. Only run code you trust.
  The service records the arguments and output. Keep secrets out of both.
  Exit 0 means good, 125 skips, and 1-124 mean bad. Repeat to test the next
  point. A run keeps one result per point. Use a new name to retest.`,

  revert: `thaddeus revert <workspace> VERSION HEAD --credential FILE --retry ID [--json]

  Stage the inverse of an accepted version in your own trusted workspace.
  Use its full signed head ID from bisect and full read and edit access.
  A conflicting path refuses the whole edit. Retry with the same ID after
  a lost reply. Checkpoint, propose and land the result under normal policy.`,

  conflicts: `thaddeus conflicts <workspace> [path] --credential <file> [--seq N] [--side base|ours|theirs] [--json]

  Inspect the latest workspace base update, or the update at journal sequence N.
  Lists base, ours and theirs by content id. Give a path to include its text
  or, with --json, its exact bytes in base64. Use --side to read one version
  when the three together exceed 8 MiB. Requires the workspace owner's
  credential with read access to the whole repository.`,

  'edit-targets': `thaddeus edit-targets <workspace> <path> --credential <file> [--json]

  Save the JSON answer to a file. Use a ready answer as --at for rename or
  edit-function. If behind, repeat to advance the graph.`,

  'edit-function': `thaddeus edit-function <name-or-id> <file> [--declaration] --at <targets.json> --credential <file> --retry <id> [--json]

  Replace the body (including braces, or an arrow expression) with the exact
  file contents. --declaration replaces the whole declaration. Use the same
  inputs and retry id after a lost response. The result is JSON.`,

  rename: `thaddeus rename <name-or-id> <new> --at <targets.json> --credential <file> --retry <id> [--json]

  Rename a workspace symbol and its references using a saved edit-targets
  answer. Use the same inputs and retry id after a lost response. The result is JSON.

  For legacy encrypted working copies:
  thaddeus rename <old> <new> [-m "<why>"] [--actor-kind human|agent:<name>@<version>] [--no-land] [--json]

  Rename a symbol as ONE signed SymbolOp rendered across its definition and
  every reference, then push + land. -m attaches a why; --no-land uploads only.
  --actor-kind declares the explanation signer's kind and requires a nonblank -m.
  Omission keeps the human default. The declaration does not prove agent
  execution or grant authority. Invalid declarations stop before any edits.`,

  history: `thaddeus history <symbol> [--json]

  Show a symbol's signed rename chain. <symbol> is a live name, a full symbol
  id, or an id prefix (as 'rename' prints).`,

  release: `thaddeus release <tag> [--view <branch>] [--notes <text>]
                         [--notes-file <path>] [--artifact <path>]...
                         [--artifact-uri <name=uri,sha256=<hex>>]... [--json]

  Create an immutable signed release over the server's current committed view.
  The default view is this working copy's branch (or main). Dirty files and
  local-only operations are ignored. --artifact hashes a local file and stores
  only its name, content-addressed SHA-256 URN, digest, and size; bytes are never
  uploaded.
  --artifact-uri records externally hosted metadata with a required SHA-256.`,

  releases: `thaddeus releases [tag] [--json]

  List immutable releases newest-first, or show one release with its signer,
  view snapshot, notes, and artifact metadata. JSON signatures are base64.`,

  grant: `thaddeus grant <did> [--paths a,b] [--max-changes N] [--max-spend N] [--max-changes-per-hour N] [--not-before ISO] [--not-after ISO] [--rolling-window-ms MS] [--json]

  Grant <did> push access to the repo, scoped to --paths (globs, default **)
  and capped at --max-changes ops (default 1,000,000). Also shares the
  decryption capability for every object this working copy can read, so the
  delegate can clone and read the repo — run 'thaddeus pull' first if your copy
  is stale, since you can only share what you can decrypt.
  Delegates upload signed operations but cannot create branches or sign shared
  landings; the owner reviews their uploaded head IDs and signs the landing.
  --max-spend caps successful lands per delegate in this repo (default 1,000,000,
  unit: land). Each land with new operations by the delegate costs one unit,
  regardless of batch size. Retries cost nothing. Replacing the grant keeps the total.
  --max-changes-per-hour caps how many delegate-authored ops the owner may land
  within any trailing rolling window (default 1 hour; override with --rolling-window-ms).
  --not-before and --not-after set strict UTC ISO-8601 validity bounds (...Z).`,

  revoke: `thaddeus revoke <did> [--json]

  Revoke a delegate's access. Revocation is terminal — issue a fresh identity
  to re-grant. Revoke fetches the current branch into an internal inspect view,
  rotates every readable object to a new content key, uploads the recalled
  ciphertexts/caps, and quarantines the DID on the server under one repo lock.
  Fresh clones no longer receive keys for recalled content; plaintext already
  read before revoke cannot be un-read.`,

  grants: `thaddeus grants [did] [--json]

  List the repo's active (non-revoked) delegations, or inspect one delegate's
  durable budget allowance, expiry, consumed events, rejection reason, and
  authoritative checkpoint (signed as repo owner or the delegate itself).`,

  policy: `thaddeus policy [--json]
thaddeus policy set [--require-provenance] [--require-checks ci,proof]
                    [--protect globs --allow dids]
                    [--forbid-deletes] [--forbid-paths globs]
                    [--release-creators owner|delegates|allowList]
                    [--release-allow dids] [--json]
thaddeus policy clear [--json]

  Show or owner-select this repo's land policy. 'set' overwrites the whole
  policy from explicit flags; 'clear' restores the default conflict-only policy.
  --require-provenance requires every incoming op to carry a verified why.
  --require-checks requires a verified provenance record from one of the named
  checker actor kinds (default examples: ci, proof). --protect blocks changes
  to protected path globs unless authored by --allow dids; when --allow is
  omitted, your DID is allowed. --forbid-deletes and --forbid-paths add typed
  standing queries. Release creation is owner-only by default; delegates admits
  active non-revoked delegates, while allowList admits the named DIDs. Changes
  take effect on the next land or release; no server restart.`,

  reputation: `thaddeus reputation <did> [--server <url>] [--json]
  thaddeus reputation export <did> [--server <url>] [--output <path>] [--json]
  thaddeus reputation import <path|-> [--server <url>] [--json]
  thaddeus reputation import --from <source-url> [--server <destination>] [--json]

  Show a DID's server-wide reputation: all trusted-host proofs, unique counted
  events, valid but untrusted-host proofs, claimed contributions, and the
  counted tally by kind.
  Export writes a public versioned JSON proof archive to stdout (or --output).
  Import reads a file or '-' from stdin; --from copies your current identity's
  archive directly between instances. Only the archive subject may import it.
  Reputation is
  server-wide, not repo-scoped: the server is resolved like 'repos' (--server,
  else your default), so this works from anywhere — no working copy needed.
  Only an attesting server co-signs eligible events. Production uses
  --attestation-aws-kms-key-arn; --host loads a local private seed and is for
  development only. A non-attesting server reports attested: 0.`,

  triage: `thaddeus triage [--agent claude|codex] [--json]

  Diagnose a broken setup with your own coding agent. Writes context.md (this
  CLI's version, OS, runtime, your configured servers and what their /version
  answered, your public DID, and the working copy's repository, branch and head)
  and prompt.md (a short seed plus the triage playbook) into
  ~/.config/thaddeus/triage/<timestamp>/, then starts claude or codex there.
  The agent asks what went wrong, investigates, and files a GitHub issue only
  after you say yes. Your identity seed is never written into either file, and
  the playbook tells the agent not to read it.

  --agent picks claude or codex. Without it, the one found on PATH is used; with
  both and a terminal you are asked, and with both and no terminal the command
  exits 2. With neither on PATH, it prints both file paths so you can paste the
  prompt into any agent, and exits 0. An explicit --agent that is not on PATH, or
    an agent that fails to start, exits 1. Otherwise it exits with the agent's
  code. With --json it never asks which agent to use, sends the agent's own
  output to stderr, and prints the file paths and the agent's exit code.`,

  serve: `thaddeus serve [--port N] [--data DIR | --s3 s3://<bucket>/<prefix> [--s3-endpoint URL] [--s3-region R] [--s3-path-style]] [--attestation-aws-kms-key-arn <exact-key-arn>] [--attestation-rate-limit <0..20>] [--host] [--sign-served-heads] [--min-merges N] [--trust-host <did> ...] [--max-request-body-bytes N] [--replay-nonce-capacity N] [--request-skew-ms N] [--repo-cache-bytes N] [--json]

  Run a durable Thaddeus server over a FileBackend at --data (default
  ./thaddeus-data) on --port (default 4000). --s3 keeps the store in an
  S3-compatible bucket (AWS S3, Cloudflare R2, MinIO) under the prefix
  instead. Credentials come from the standard AWS chain: AWS_ACCESS_KEY_ID and
  AWS_SECRET_ACCESS_KEY, a profile, or a role. --s3-endpoint (or
  AWS_ENDPOINT_URL_S3) names a store other than AWS and puts the bucket in the
  path; --s3-region defaults to AWS_REGION, else us-east-1. Startup lists the
  bucket once and exits 1 if it cannot. Run one server per data directory or
  bucket prefix: repository locks live in the server process. serve exits 1
  if another server is running on the same store, after watching its node
  record for five of its heartbeats (10 s at the default), and exits 1 if
  another server takes the store over.
  See docs/node-guard.md and docs/s3-backend.md. Production attestation uses an
  exact AWS KMS Ed25519 key ARN; startup validates KMS before binding. --host
  is mutually exclusive and development-only because it loads the operator's
  local private signing seed. --attestation-rate-limit sets the subject-wide
  rolling-hour issuance cap (default/max 20; 0 disables issuance).
  --sign-served-heads uses the configured KMS or development signer to record
  each distinct head on first read. See @thaddeus.run/log for verification.
  --min-merges gates land on unique trusted merge events per op author.
  --trust-host is repeatable and forms an exact foreign-host DID allowlist;
  the active attester DID is trusted automatically and trust is not transitive.
  --replay-nonce-capacity bounds live durable signed-request nonces (default
  100000, maximum 1000000). --request-skew-ms narrows accepted timestamp skew
  from the protocol maximum/default of 300000 ms.
  An open repository holds all its encrypted objects in memory.
  --repo-cache-bytes caps the estimated memory of open repositories (default
  268435456, or 256 MiB), closing the least recently used first. The
  repository opened last, and repositories a request or a live pull cursor is
  using, stay open beyond it. serve logs a "repo cache:" line for each open
  and close, with the repository's size and the process's resident memory.
  Per-owner storage quotas: --max-repositories (100), --max-objects (100000),
  --max-object-bytes (1073741824 encoded object bytes). Creation windows use
  --repository-creation-limit (20), --object-creation-limit (10000), and
  --creation-window-ms (3600000). All six must be positive safe integers at
  most 2251799813685247 (floor(Number.MAX_SAFE_INTEGER / 4)); larger values
  fail startup with "invalid quota configuration" and exit code 2.
  Delegated uploads consume the repository owner's budget. Quotas and windows
  persist across restart; deleting data frees storage, but not creation rate.
    --max-request-body-bytes sets the inclusive request-body limit (default
  16777216, or 16 MiB) and must be a positive integer no greater than
  Number.MAX_SAFE_INTEGER - 1. With --json, serve prints one line,
  {"type":"listening",...} with its url and store, and nothing more until it
  stops.`,

  'store-copy': `thaddeus store-copy --from <DIR|s3://bucket/prefix> --to <DIR|s3://bucket/prefix> [--s3-endpoint URL] [--s3-region R] [--s3-path-style] [--json]

  Copy every record of a server's store into an empty one, then read each
  record back from both and compare. Moves a server from a data directory to a
  bucket, or back. Stop the server first: a record that changes during the
  copy fails it. The destination must be empty. Replay nonces are not copied,
  so start the server on the copy no sooner than 10 minutes after you stopped
  the old one: the sum of two servers' request skew windows, at most 5 minutes
  each. The --s3-* flags and credentials
  work as for serve. See docs/s3-backend.md.`,

  'store-inventory': `thaddeus store-inventory --store <DIR|s3://bucket/prefix> [--out FILE] [--s3-endpoint URL] [--s3-region R] [--s3-path-style] [--json]

  Read every record of a stopped server's store and print how many there are,
  their bytes and one digest over every key and its SHA-256. Two stores with
  the same records have the same digest. With --out, also write the inventory
  (each key with its size and SHA-256) to FILE, which must not exist yet. Keep
  it beside a backup, and check a restore against it with store-verify.
  Replay nonces are not listed. A directory that does not exist is refused.
  See docs/backend-recovery.md.`,

  'store-verify': `thaddeus store-verify --store <DIR|s3://bucket/prefix> --against <DIR|s3://bucket/prefix|FILE> [--s3-endpoint URL] [--s3-region R] [--s3-path-style] [--json]

  Check that a stopped server's store holds exactly the records of another
  store, read now from both, or of an inventory FILE from store-inventory.
  Prints "match" with the digest and exits 0, or names up to 20 missing,
  extra and changed keys of each kind and exits 1. Use it after a restore, a
  migration or a rollback. See docs/backend-recovery.md.`,
};
