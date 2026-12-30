# JSON output and error codes

Every `thaddeus` command takes `--json`. With it, the command prints data a
program can parse instead of text a person reads, and every failure carries a
stable code. This page is for anyone driving Thaddeus from a script or an agent:
the rules, the shape each command prints, every error code, and how each command
maps onto the SDK (`@thaddeus.run/client`) and the keyless server's HTTP routes,
so a program can skip the CLI.

The helpers that implement the rules live in `packages/cli/src/json.ts`. A new
command should use them rather than print JSON by hand.

## The rules

- **One value on stdout.** With `--json`, stdout carries exactly one JSON value
  on one line (`JSON.stringify`), and nothing else. `--json` may appear anywhere
  on the command line before a `--`.
- **Streams print JSON Lines.** `serve`, `hub login` and `hub migrate` print one
  JSON object per line, each with a `type` field. `watch` prints one semantic
  event per line, with a `kind` field, as it always has.
- **Text goes to stderr.** The lines a person would read still go somewhere: to
  stderr. Progress of long commands (`store-copy`, `store-inventory`,
  `store-verify`) was on stderr already.
- **Warnings** are in the result's `warnings: string[]` field where a command
  has any, and on stderr. They are never text on stdout.
- **A failure prints the error envelope** on stdout (see below) and exits with
  the code the command uses in text mode: 2 for a usage error, 1 for most
  others.
- **No prompts.** A command never asks a question in JSON mode. Where it would
  (`hub rollback` without `--yes`, `triage` choosing between two agents), it
  fails instead.

Three commands differ:

- `show --json` prints its result and exits 1 when a requested path is missing
  or unreadable; the result's `missing` and `unreadable` lists say which.
- `watch --json` keeps stdout for its events only, so a redirected stdout is a
  clean event stream. Its failure is the envelope as one line on stderr, with
  exit code 2 for usage and 1 otherwise.
- `mcp` keeps stdout for the Model Context Protocol's JSON-RPC messages, one a
  line, in every mode, since an MCP client reads it. Its failures go to stderr
  with exit code 2 for usage and 1 otherwise: as text, and with `--json` as the
  envelope on one line. A refusal of a tool call is a tool result with `isError`
  and the service's code, as [the agent guide](agent-guide.md) shows.

## The error envelope

```ts
type Failure = {
  error: {
    code: string; // stable, lower_snake_case; see the tables below
    message: string; // the same text the command prints in text mode
    status?: number; // the HTTP status, only when a server or hub answered
    details?: Record<string, unknown>; // extra facts, only when there are any
  };
};
```

For example, creating a repository whose name is taken:

```json
{
  "error": {
    "code": "exists",
    "message": "repo acme/web already exists",
    "status": 409
  }
}
```

Where a code comes from:

1. A failure the CLI detects itself has a CLI code (next section).
2. A refusal from the keyless server passes the server's `code` through
   unchanged, with `status` and any extra body fields as `details`. A server
   older than error codes sends none. The SDK then uses the body's `error` text
   where it is itself a server code (older review refusals sent `out_of_scope`
   that way), and otherwise the default code for the HTTP status. That default
   is coarser than a named code: an older server's taken repository name is
   `conflict`, where a current server says `exists`.
3. A refusal from a hub passes the hub's code through (`HubRefusal.code`), with
   `status`.
4. A verification failure inside the SDK (a forked history, a record that does
   not verify) keeps the SDK's code (`ClientError.code`).
5. Anything else is `failed`, with its message.

## CLI error codes

| Code                       | Exit   | Meaning                                                                                                                                                                      |
| -------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage`                    | 2      | The command line is wrong: an unknown command or flag, a missing argument, a bad value. A flag `parseArgs` rejects exits 1, except for `init` and `identity` (2), as before. |
| `no_identity`              | 1      | This machine has no identity; run `thaddeus identity init`. `init` exits 2.                                                                                                  |
| `no_server`                | 2      | No `--server` and no default server; `details` has none, the message lists the ways to set one.                                                                              |
| `not_a_working_copy`       | 2      | The command needs a working copy and the directory is not in one.                                                                                                            |
| `not_found`                | 1      | Something named locally does not exist: an operation prefix, a symbol, a committed file, a branch.                                                                           |
| `ambiguous`                | 2      | An operation or symbol prefix matches more than one.                                                                                                                         |
| `exists`                   | 2      | The target already exists: a workspace directory, an agent credential file for `hub agent`, or a signed head history for `pull --bootstrap-head`.                            |
| `init_conflict`            | 2      | `init` found conflicting local state, a nested working copy, or a repository name in use.                                                                                    |
| `dirty_tree`               | 2      | The working tree has uncommitted changes.                                                                                                                                    |
| `unpublished_commits`      | 2      | The working copy has commits the server does not have.                                                                                                                       |
| `owner_signature_required` | 1      | Only the repository owner can sign the shared head. `details.heads` lists the uploaded heads to hand to the owner.                                                           |
| `not_owner`                | 1      | Only the owner may do this (`reviewer grant`/`revoke`, `hub migrate` of a repository this key does not own).                                                                 |
| `forbidden`                | 1      | `veto`: no active reviewer grant covers the operation.                                                                                                                       |
| `confirmation_required`    | 2 or 1 | A destructive command needs `--yes`: `delete` (exit 2), `hub rollback` in JSON mode (exit 1).                                                                                |
| `rejected`                 | 1      | The server answered but did not accept the record: a veto, a veto withdrawal, a reviewer revocation.                                                                         |
| `not_landed`               | 1      | A land was blocked by a server older than land codes; newer servers say why (see "Land outcomes").                                                                           |
| `recall_incomplete`        | 1      | `revoke` revoked the DID, but some objects could not be rotated or were rejected. `details` has the counts.                                                                  |
| `store_mismatch`           | 1      | `store-verify` found missing, extra or changed records. `details` has the counts and the first 20 keys of each kind.                                                         |
| `store_in_use`             | 1      | `serve`: another server is running on the same store.                                                                                                                        |
| `store_lost`               | 1      | `serve`: another server took the store over while this one served (a JSON line before exit).                                                                                 |
| `not_logged_in`            | 1      | `hub`: this machine is not linked to a hub.                                                                                                                                  |
| `key_changed`              | 1      | `hub`: this machine's key changed since it was linked.                                                                                                                       |
| `not_migrated`             | 1      | `hub status`/`rollback` need a `hub migrate` to this hub from this machine first.                                                                                            |
| `expired`                  | 1      | `hub login`: the code expired before it was approved.                                                                                                                        |
| `cancelled`                | 1      | `hub login` was cancelled, or `hub rollback` was answered no.                                                                                                                |
| `agent_not_found`          | 1      | `triage --agent` names an agent that is not on PATH.                                                                                                                         |
| `agent_failed`             | 1      | `triage` could not start the agent.                                                                                                                                          |
| `not_updatable`            | 1      | `update` cannot replace this binary: it was installed with npm (`details.command` is the npm command) or runs from source.                                                   |
| `bad_credential_file`      | 1      | `mcp` or `hub agent --renew` was given a file that is not an agent credential file.                                                                                          |
| `unreachable`              | 1      | The network request failed before any server answered.                                                                                                                       |
| `failed`                   | 1      | Anything else. The message says what happened.                                                                                                                               |

A `hub migrate` that fails after it started adds `details.resumable: true`: run
the same command again to continue.

### SDK verification codes

These come from `ClientError` in `@thaddeus.run/client` and reach the envelope
unchanged.

| Code                                                                                                                                                                                                                                        | Meaning                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `malformed_record`, `bad_signature`, `bad_id`, `wrong_repo`, `wrong_view`, `wrong_owner`, `rollback`, `fork`, `gap`, `broken_previous`, `dropped_heads`, `invalid_operation`, `duplicate_operation`, `missing_operation`, `extra_operation` | A signed head or its history did not verify against the locally pinned owner and chain. |
| `owner_signature_required`                                                                                                                                                                                                                  | Landing, branching or bootstrapping a shared head needs the owner's key.                |
| `exists`                                                                                                                                                                                                                                    | A signed head history already exists for the view being bootstrapped.                   |
| `server_mismatch`                                                                                                                                                                                                                           | The server answered with a different record than the one the client signed.             |
| `invalid_record`                                                                                                                                                                                                                            | A release record from the server does not verify.                                       |
| `missing_object`                                                                                                                                                                                                                            | The local store has no object for a file being revealed.                                |
| `malformed_review_history`                                                                                                                                                                                                                  | The server's review history page is not the expected shape.                             |
| `bad_cursor`, `page_limit_exceeded`, `pagination_snapshot_changed`                                                                                                                                                                          | Paging through a listing failed (after the client's own retries).                       |

## Keyless server error codes

Every error body from `thaddeus serve` is `{ error, code, ...details }`. `error`
is the human message older clients read; `code` is what a program branches on. A
route that names no code gets the default for its status.

| Code                                                                                                                                                                                                                                                | Status   | Meaning                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `malformed`                                                                                                                                                                                                                                         | 400      | Default: a body, path, header or field the server cannot use.                                                                                |
| `unsigned`                                                                                                                                                                                                                                          | 401      | Default: the request is unsigned, its signature fails, or it was replayed.                                                                   |
| `forbidden`                                                                                                                                                                                                                                         | 403      | Default: the signer may not do this (for example, push without a grant, import someone else's archive).                                      |
| `not_found`                                                                                                                                                                                                                                         | 404      | Default: no such repository, view, release or route.                                                                                         |
| `conflict`                                                                                                                                                                                                                                          | 409      | Default: the request conflicts with the stored state.                                                                                        |
| `gone`, `unprocessable`                                                                                                                                                                                                                             | 410, 422 | Defaults; in practice the pagination codes below.                                                                                            |
| `too_large`                                                                                                                                                                                                                                         | 413      | Default: the request body is over `--max-request-body-bytes`; `maxBytes` says the limit.                                                     |
| `protocol_mismatch`                                                                                                                                                                                                                                 | 426      | The client speaks another wire protocol; `serverProtocol` and `clientProtocol` say which.                                                    |
| `precondition_required`                                                                                                                                                                                                                             | 428      | Default for 428; the server sends `bootstrap_required`.                                                                                      |
| `rate_limited`                                                                                                                                                                                                                                      | 429      | Default for 429.                                                                                                                             |
| `internal`, `unavailable`                                                                                                                                                                                                                           | 500, 503 | Defaults: a server fault, or a dependency that is down.                                                                                      |
| `refused`                                                                                                                                                                                                                                           | other    | Default for any other 4xx.                                                                                                                   |
| `not_owner`                                                                                                                                                                                                                                         | 403      | Only the repository owner may do this (delete, grant, revoke, policy, reveal, reviewer grants).                                              |
| `owner_signature_required`                                                                                                                                                                                                                          | 403      | A shared head (land, new branch, head bootstrap) must be signed by the owner.                                                                |
| `wrong_owner`                                                                                                                                                                                                                                       | 403      | `POST /repos`: the genesis head is signed by someone other than the request signer.                                                          |
| `exists`                                                                                                                                                                                                                                            | 409      | The repository, branch, release tag or signed view already exists.                                                                           |
| `stale`                                                                                                                                                                                                                                             | 409      | The client's copy is behind: a stale ciphertext, a view that changed during a release, a policy changed meanwhile. Pull and retry.           |
| `bootstrap_required`                                                                                                                                                                                                                                | 428      | The view has no signed head yet; the owner runs `thaddeus pull --bootstrap-head`.                                                            |
| `revoked`                                                                                                                                                                                                                                           | 403, 409 | A delegate or grant was revoked; revocation is terminal, grant a fresh identity. (Also a review code, 403.)                                  |
| `not_yet_valid`, `expired`                                                                                                                                                                                                                          | 403      | The signed delegation is outside its `not_before`/`not_after` UTC validity window.                                                           |
| `unverified_spend`                                                                                                                                                                                                                                  | 400      | `POST /repos/:name/land` rejected a client-reported `spend`, `cost`, or `meter` field without verifiable metering evidence.                  |
| `budget_storage_unavailable`, `clock_skew`, `stale_counter`, `corrupt_state`                                                                                                                                                                        | 503      | Delegation budget enforcement failed closed due to unreachable storage, excessive clock regression, checkpoint rewind, or corrupt state.     |
| `unknown_heads`                                                                                                                                                                                                                                     | 400      | A land names heads the server has not received; push first.                                                                                  |
| `malformed_record`, `bad_signature`, `bad_id`, `wrong_repo`, `wrong_view`, `wrong_owner`, `rollback`, `fork`, `gap`, `broken_previous`, `dropped_heads`, `invalid_operation`, `duplicate_operation`, `missing_operation`, `extra_operation`         | 400, 409 | A signed head record or chain the server cannot accept: 400 when it cannot decode or check it, 409 when it does not follow the current head. |
| `replay_capacity_exceeded`                                                                                                                                                                                                                          | 429      | The replay-protection store is full; retry after `retry-after` seconds.                                                                      |
| `replay_store_unavailable`                                                                                                                                                                                                                          | 503      | The replay-protection store cannot be read.                                                                                                  |
| `archive_too_large`, `contribution_limit_exceeded`, `field_too_large`, `veto_limit_exceeded`                                                                                                                                                        | 413      | An input limit; the body names the limit (`maxBytes`, `maxContributions`, `maxVetoes`).                                                      |
| `invalid_pagination`                                                                                                                                                                                                                                | 400      | A `limit` or `cursor` query the server does not accept.                                                                                      |
| `pagination_cursor_invalid`                                                                                                                                                                                                                         | 410      | The cursor expired or never existed; start the listing again.                                                                                |
| `pagination_snapshot_changed`                                                                                                                                                                                                                       | 409      | The listing changed between pages; start again.                                                                                              |
| `pagination_capacity_exceeded`                                                                                                                                                                                                                      | 429      | Too many open cursors; retry later.                                                                                                          |
| `page_item_too_large`                                                                                                                                                                                                                               | 422      | One stored item is larger than a page may be.                                                                                                |
| `repository_quota_exceeded`, `object_quota_exceeded`, `object_bytes_quota_exceeded`                                                                                                                                                                 | 403      | The owner's storage quota is used up. `quota` names the setting (`maxRepositories`, `maxObjects`, `maxObjectBytes`) and `limit` its value.   |
| `repository_creation_rate_limited`, `object_creation_rate_limited`                                                                                                                                                                                  | 429      | The owner's creation window is used up; `quota` and `limit` as above, and `retry-after` says when it reopens.                                |
| `quota_batch_too_large`                                                                                                                                                                                                                             | 413      | One request would change more quota records than a batch may.                                                                                |
| `quota_storage_unavailable`                                                                                                                                                                                                                         | 503      | The quota records cannot be read; retry.                                                                                                     |
| `repository_not_found`, `repository_exists`                                                                                                                                                                                                         | 404, 409 | The quota ledger's view of a repository that is missing or already exists.                                                                   |
| `malformed_review`, `unexpected_review_payload`                                                                                                                                                                                                     | 400      | A veto, reviewer grant, revocation or withdrawal that is not the expected record.                                                            |
| `signer_mismatch`, `active_limit`, `clock_regressed`, `corrupt`, `grant_mismatch`, `invalid`, `invalid_signature`, `missing_review_authority`, `out_of_scope`, `rate_limit`, `unauthorized`, `unknown_target`, `withdrawn`, `wrong_repo`, `revoked` | 403      | The review log refused the record; the code names the rule it broke.                                                                         |

The list is exported as `SERVER_ERROR_CODES` from `@thaddeus.run/server` (and
re-exported by `@thaddeus.run/client`), with `defaultErrorCode(status)`.

### Land outcomes

A blocked land is an answer, not an error: `POST /repos/:name/land` returns 200
with `landed: false`, a human `reason`, and a `code`. The CLI turns it into a
failure envelope with that code (exit 1), with `reason` and `conflicts` in
`details`. Delegation refusals also include `details.budgetCode` and
`details.checkpoint` when the server supplies them.

| Code                | Meaning                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `conflict`          | The default conflict policy: two incoming changes touch the same path.                                                               |
| `vetoed`            | A standing veto from an authorized reviewer covers an incoming operation.                                                            |
| `delegation_denied` | A delegate's operation is outside its grant's paths, validity period, budget or rolling window.                                      |
| `policy_denied`     | The repository's land policy (provenance, checks, protected paths, standing queries), a reputation floor, or a custom server policy. |
| `nothing_to_land`   | Nothing incoming: the heads are already landed, or the source is empty or unknown.                                                   |

## What each command prints

Types are written TypeScript-style. Op, head and object ids are hex strings.
Commands marked "existing shape" printed this JSON before `--json` covered every
command; their shapes are unchanged.

### Setup

```ts
// thaddeus --version | -v | version
{ version: string }
// thaddeus help [<command>], thaddeus <command> --help
{ topic: string | null; text: string }
// thaddeus identity init [--force]
{ did: string; created: boolean }
// thaddeus whoami (existing shape)
{ did: string }
// thaddeus use [<url>] [--hosted] [--clear]   (bare `use` is the existing shape)
{ defaultServer: string | null }
// thaddeus update [--channel release|nightly] [--check]
{
  channel: 'release' | 'nightly';
  channelChanged: boolean; // --channel switched and saved the channel
  installed: string; // e.g. v0.1.14-alpha
  newest: string;
  action: 'up_to_date' | 'available' | 'updated'; // available: --check found a newer build
  warnings: string[];
}
// thaddeus triage [--agent claude|codex]
// Starts the agent as in text mode, with its stdout sent to stderr, then prints:
{ dir: string; prompt: string; context: string; agent: 'claude' | 'codex' | null; exitCode: number | null }
```

### Repositories

```ts
// thaddeus init <name> [--server URL]
{
  repo: string; root: string; owner: string; server: string;
  alreadyInitialized: boolean;
  ignoreSource: string; includedFiles: number; skippedEntries: number;
  warnings: string[];
}
// thaddeus create <repo> [--server URL]
{ name: string; owner: string; server: string }
// thaddeus repos [--mine] [--server URL] (existing shape)
{ name: string; owner: string | null }[]
// thaddeus clone <repo> [dir] [--server URL] [--owner DID]
{ repo: string; server: string; dir: string; branch: 'main'; owner: string | null; heads: string[] }
// thaddeus delete <repo> --yes
{ deleted: string; server: string }
```

### Working tree

```ts
// thaddeus status (existing shape)
{ branch: string; clean: boolean; added: string[]; modified: string[]; deleted: string[]; ahead: number; skipped: string[] }
// thaddeus show [--view B] [path...] (existing shape; exits 1 with this result when missing/unreadable is non-empty)
{
  view: string;
  files: { path: string; binary: boolean; bytes: number; text?: string }[];
  skipped: string[]; unreadable: string[]; missing: string[];
}
// thaddeus diff [--staged | --from NAME --to NAME [--tags]] [path...]
{
  path: string; status: 'added' | 'modified' | 'deleted';
  binary: boolean; truncated: boolean;
    lines: { tag: ' ' | '-' | '+'; text: string }[];
}[]
// thaddeus pull [--bootstrap-head]
{ repo: string; branch: string; heads: string[]; bootstrapped: boolean }
// thaddeus branch (existing shape)
{ current: string; branches: string[] }
// thaddeus branch <name>
{ branch: string; heads: string[] }
// thaddeus workspace <branch> [dir]
{ dir: string; branch: string; heads: string[]; store: string }
```

`push`, `land` and `rename` share one result shape. `synced` says whether this
working copy now matches the published heads; when it is false the remote has
changes this copy lacks (the text says "re-clone" or "pull"). It is null when
the command published nothing and so did not ask the server
(`nothing_to_publish`, `nothing_to_land`, `nothing_renamed`): run `pull` to
learn whether the copy is behind.

```ts
// thaddeus push [-m why] [--actor-kind K] [--no-land]
{
  status: 'nothing_to_publish' | 'uploaded' | 'landed'; // uploaded: --no-land
  branch: string;
  uploaded: { objects: number; ops: number; caps: number; prov: number; veto: number; symop: number; pending: number } | null;
  rejected: { kind: string; id: string; reason: string }[];
  heads: string[];
  synced: boolean | null;
  warnings: string[];
}
// thaddeus land                 (your unpublished commits; from is null)
// thaddeus land <branch>        (that branch into the current one)
{
  status: 'landed' | 'nothing_to_land'; // nothing_to_land: the branch has no heads
  from: string | null; into: string;
  incoming: string[]; // op ids
  heads: string[]; synced: boolean | null; warnings: string[];
}
// thaddeus land <branch> --dry-run (existing shape)
{ from: string; into: string; incoming: string[]; conflicts: { path: string; ops: string[]; winner: string }[] }
// thaddeus rename <old> <new> [-m why] [--actor-kind K] [--no-land]
{
  status: 'nothing_renamed' | 'uploaded' | 'landed';
  from: string; to: string; symbol: string; edits: number; branch: string;
  uploaded?: PushCounts; rejected?: Rejected[]; // absent when nothing_renamed
  heads: string[]; synced: boolean | null; warnings: string[];
}
```

A blocked land fails with the land outcome code. A delegate's push or land fails
with `owner_signature_required`, and `details` holds `heads` (to hand to the
owner) and, for push and rename, `uploaded` and `rejected`.

### History and meaning (existing shapes)

```ts
// thaddeus log [--path PATH] [--since ISO] [--until ISO]
{ id: string; at: string; path: string; author: string; vetoed: boolean; reviewState: 'last-synced';
  why: { status: string; actor_kind: string; intent: string }[] }[]
// thaddeus query why <op>, thaddeus why <op>
{ op: QueryOp; verified: boolean; records: { status: string; actor: string; actor_kind: string; intent: string; reasoning: string; task: string | null }[] }
// thaddeus next <tag>, thaddeus query touched-since <ISO>, thaddeus query by <did> [--since] [--until]
QueryOp[] // QueryOp = { id, path, at, author, lamport: number, kind: 'write' | 'delete' }
// thaddeus query callers <symbol>    the graph's Symbol and Definition records
{ symbol: Symbol; definition: Definition | null }[]
// thaddeus query references <name>  the graph's Reference records ({ path, line, ... })
Reference[]
// thaddeus history <symbol>
{ symbol: string; renames: { from: string; to: string; verified: boolean; author: string }[] }
// thaddeus vetoes <op>
{ op: { id: string; path: string }; reviewState: 'last-synced';
  vetoes: { id: string; status: string; lifecycle: string; reviewer: string; reason: string; at: string }[] }
// thaddeus release <tag> ..., thaddeus releases <tag>
Release // the signed release record, `sig` as base64
// thaddeus releases
Release[]
```

### Review and access

```ts
// thaddeus veto <op> [-m reason] [--grant id]
{ veto: string; op: string; reason: string; grant: string; warnings: string[] }
// thaddeus veto withdraw <veto-id> [-m reason]
{ withdrawn: string; warnings: string[] }
// thaddeus reviewer grant <did> --paths a,b [...]
{ grant: string; reviewer: string; paths: string[]; maxVetoesPerHour: number; maxActiveVetoes: number; warnings: string[] }
// thaddeus reviewer list (existing shape)
{ id: string; reviewer: string; paths: string[]; maxVetoesPerHour: number; maxActiveVetoes: number }[]
// thaddeus reviewer revoke <grant-id>
{ revoked: string; warnings: string[] }
// thaddeus grant <did> [--paths] [--max-changes N] [--max-spend N] [--max-changes-per-hour N] [--not-before ISO] [--not-after ISO] [--rolling-window-ms MS]
{ agent: string; paths: string[]; maxChanges: number; maxSpend: number; spendUnit: 'land'; maxChangesPerHour: number | null; not_before: string | null; not_after: string | null; rollingWindowMs: number; delegationId: string | null; shared: number }
// thaddeus grants
{ agent: string; paths: string[]; maxChanges: number; maxSpend: number; spendUnit: 'land'; maxChangesPerHour: number | null; not_before: string | null; not_after: string | null; rollingWindowMs: number }[]
// thaddeus grants <did>
RepoDelegationBudget // { repo, agent, operator, delegationId, revoked, revokedAt, revokedBy, limits, expiry, used, remaining, eligible, rejectionCode, rejectionReason, lastRejection, checkpoint, events, audit }
// thaddeus revoke <did>   (recall_incomplete carries the same object in details)
{ revoked: string; rotated: number; uploaded: number; skipped: string[]; rejected: { kind: string; id: string; reason: string }[] }
// thaddeus policy, policy set ..., policy clear (existing shape)
RepoPolicyRecord // { version: 1, restrictPaths, standingQueries, requireVerifiedProvenance, requirePassingChecks, release }
// thaddeus schedule-reveal <path> --at ISO (existing shape)
{ path: string; object: string; at: string; scheduled: boolean; released: boolean; public: boolean }
// thaddeus reveal <path> (existing shape)
{ path: string; object: string; released: boolean; public: boolean }
// thaddeus reputation <did> (existing shape)
{ subject: string; attested: number; counted: number; untrusted: number; claimed: number; byKind: Record<string, number> }
// thaddeus reputation export <did> [--output PATH]
{ subject: string; contributions: number; output: string | null; archive: ReputationArchive | null } // archive when not written to --output
// thaddeus reputation import <path|-> | --from URL (existing shape)
{ subject: string; imported: number; duplicates: number; total: number }
```

### Hub

```ts
// thaddeus hub login [url]   (JSON Lines)
{
  type: 'code';
  verifyUrl: string;
  userCode: string;
  did: string;
  machine: string;
  expiresIn: number;
}
{
  type: 'linked';
  did: string;
  email: string;
  url: string;
  service: string | null;
}
// thaddeus hub logout
{
  removed: boolean;
  path: string;
  url: string | null;
  email: string | null;
}
// thaddeus hub migrate <server-url> <source-repo> --to <org>/<repo>   (JSON Lines)
{
  type: 'progress';
  message: string;
} // one per step, the text line a person would read
{
  type: 'result';
  org: string;
  repo: string;
  alreadyCutOver: boolean;
  at: string | null;
  files: number | null;
  version: number | null;
}
// thaddeus hub status <org>/<repo>
{
  org: string;
  repo: string;
  state: 'receiving' |
    'importing' |
    'verified' |
    'cutover' |
    'rolled_back' |
    null;
  at: string | null;
}
// thaddeus hub rollback <org>/<repo> --yes   (without --yes: confirmation_required)
{
  org: string;
  repo: string;
  url: string;
  withdrawn: true;
}
// thaddeus hub agent <org>/<repo> --out FILE [...]   (an existing FILE without --force: exists)
// thaddeus hub agent --renew FILE
{
  file: string; // the credential file, an absolute path
  did: string; // the agent key
  org: string;
  repo: string;
  scopes: ('read' | 'edit' | 'integrate')[];
  paths: string[];
  except: string[];
  principal: string; // this machine's key, which opened the session
  expiresAt: string; // ISO 8601
}
```

`thaddeus mcp --credential FILE` prints no JSON of its own: its stdout is the
MCP session (see the rules above).

A failure in a stream is the envelope as the last line.

### Server and stores

```ts
// thaddeus serve ...   (JSON Lines: one line, then nothing until it stops)
{
  type: 'listening'; url: string; port: number;
  store: string; backend: 'file' | 's3'; version: string;
  attester: string | null; // the attesting DID, from KMS or --host
  limits: { maxRequestBodyBytes: number; replayNonceCapacity: number; requestSkewMs: number; /* page and archive limits */ };
  trustedReputationHosts: string[];
}
{ type: 'stopped' } // stopped by a signal before it served
// a lost store prints the envelope (store_lost) as a line before it exits
// thaddeus store-copy --from L --to L
{ from: string; to: string; keys: number; bytes: number }
// thaddeus store-inventory --store L [--out FILE]
{ store: string; keys: number; bytes: number; digest: string; out: string | null }
// thaddeus store-verify --store L --against L|FILE   (a mismatch is store_mismatch)
{ store: string; against: string; match: true; keys: number; bytes: number; digest: string }
```

### Watch

```ts
// thaddeus watch [symbol] [--kind K]... [--interval D]   (JSON Lines, existing shape)
| { kind: 'defined'; symbol: string; name: string; path: string }
| { kind: 'removed'; symbol: string; name: string }
| { kind: 'renamed'; symbol: string; from: string; to: string }
| { kind: 'moved'; symbol: string; from: { path: string; line: number }; to: { path: string; line: number } }
| { kind: 'references-changed'; symbol: string; added: Reference[]; removed: Reference[] }
```

The hidden `checkout`, `switch` and `merge` only explain the workspace and land
model; with `--json` they fail with `usage`.

## SDK and HTTP parity

Every command that talks to a server does so through a method of
`@thaddeus.run/client` (the `Client` class, plus `probeServerVersion`) or, for a
hub, `HubClient` and `HubMigration` in `packages/cli/src/hub-client.ts`. A
program can call those methods, or the HTTP routes behind them, and get the same
results and the same error codes. Paths below drop the server URL; `:name` is
the URL-encoded repository name.

Names differ in a few places, and the HTTP routes keep their names for wire
compatibility:

- A CLI **branch** is a **view** in the SDK and on the wire (`listViews`,
  `createView`, `/views`).
- `pull` and `clone` both read `GET /repos/:name/pull`.
- `push` is two steps: the SDK's `push` uploads, `land` publishes.
- `delete` is `deleteRepo` and `DELETE /repos/:name`; `release` is
  `createReleaseWithOutcome` and `POST /releases`.
- `veto withdraw` is `withdrawVeto` and `/veto-withdrawals`; `reviewer revoke`
  is `revokeReviewer` and `/reviewer-revocations`.
- `schedule-reveal` is `scheduleReveal` and `POST /reveals`; `reveal` is
  `reveal` and `POST /reveals/:object`.

| CLI command                       | SDK method(s)                                                                                                                                                                                                                                   | HTTP route(s)                                                                                                                                                                                                                  | Codes to expect beyond the defaults                                                                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init <name>`                     | `Client.createRepo`, then `Client.clone`; a resumed init first tries `Client.clone`                                                                                                                                                             | `GET /repos/:name/pull`, `POST /repos`                                                                                                                                                                                         | `exists`, `wrong_owner`, `repository_quota_exceeded`, `repository_creation_rate_limited`                                                                                         |
| `create <repo>`                   | `Client.createRepo`                                                                                                                                                                                                                             | `POST /repos`                                                                                                                                                                                                                  | `exists`, `wrong_owner`, `repository_quota_exceeded`, `repository_creation_rate_limited`                                                                                         |
| `repos`                           | `Client.listReposWithOwners` (pages of `listReposPage`)                                                                                                                                                                                         | `GET /repos`                                                                                                                                                                                                                   | pagination codes                                                                                                                                                                 |
| `clone <repo>`                    | `Client.clone`                                                                                                                                                                                                                                  | `GET /repos/:name/pull`                                                                                                                                                                                                        | `bootstrap_required`, head verification codes                                                                                                                                    |
| `delete <repo>`                   | `Client.deleteRepo`                                                                                                                                                                                                                             | `DELETE /repos/:name`                                                                                                                                                                                                          | `not_owner`                                                                                                                                                                      |
| `pull`                            | `Client.pull`; with `--bootstrap-head` first `Client.bootstrapHead`                                                                                                                                                                             | `GET /repos/:name/pull`; `POST /repos/:name/heads/bootstrap`                                                                                                                                                                   | `bootstrap_required`, `owner_signature_required`, `exists`, head codes                                                                                                           |
| `watch`                           | `Client.clone`, then `Client.pull` on each poll                                                                                                                                                                                                 | `GET /repos/:name/pull`                                                                                                                                                                                                        | as `pull`                                                                                                                                                                        |
| `branch`                          | `Client.listViews` (pages of `listViewsPage`, chains from `GET .../views/:view`)                                                                                                                                                                | `GET /repos/:name/views`, `GET /repos/:name/views/:view`                                                                                                                                                                       | head codes                                                                                                                                                                       |
| `branch <name>`                   | `Client.createView`                                                                                                                                                                                                                             | `POST /repos/:name/views`                                                                                                                                                                                                      | `exists`, `owner_signature_required`                                                                                                                                             |
| `workspace <branch>`              | `Client.listViews`, `Client.pull`                                                                                                                                                                                                               | `GET /repos/:name/views`, `GET /repos/:name/pull`                                                                                                                                                                              | as `branch` and `pull`                                                                                                                                                           |
| `show --view`                     | `Client.listViews`, `Client.pull`                                                                                                                                                                                                               | as `workspace`                                                                                                                                                                                                                 | as `workspace`                                                                                                                                                                   |
| `diff --from v1 --to v2 [--tags]` | `Client.listViews` unless given `--tags`, `Client.getRelease` for tags, `Client.clone` in memory                                                                                                                                                | as `workspace`, plus `GET /repos/:name/releases/:tag` for tags                                                                                                                                                                 | as `workspace`, `not_found`, `invalid_record`                                                                                                                                    |
| `next <tag>`                      | `Client.getRelease`, `Client.clone` in memory                                                                                                                                                                                                   | `GET /repos/:name/releases/:tag`, `GET /repos/:name/pull`                                                                                                                                                                      | `not_found`, `invalid_record`, head codes                                                                                                                                        |
| `push`                            | `Client.members` (via `listGrants`), `Client.push`, `Client.land`                                                                                                                                                                               | `GET /repos/:name/grants`, `POST /repos/:name/push`, `GET /repos/:name/views/:view`, `POST /repos/:name/land`                                                                                                                  | `forbidden`, `object_quota_exceeded`, `object_bytes_quota_exceeded`, `object_creation_rate_limited`, `too_large`, `stale`, `owner_signature_required`, head codes, land outcomes |
| `land`, `land <branch>`           | `Client.land`; for a branch first `Client.listViews`, `Client.pull`                                                                                                                                                                             | `GET /repos/:name/views/:view`, `POST /repos/:name/land`                                                                                                                                                                       | `owner_signature_required`, `unknown_heads`, `bootstrap_required`, head codes, land outcomes                                                                                     |
| `land <branch> --dry-run`         | `Client.listViews`, `Client.pull` (the preview itself is local)                                                                                                                                                                                 | `GET /repos/:name/views`, `GET /repos/:name/pull`                                                                                                                                                                              | as `workspace`                                                                                                                                                                   |
| `rename`                          | `Client.members`, `Client.push`, `Client.land`                                                                                                                                                                                                  | as `push`                                                                                                                                                                                                                      | as `push`                                                                                                                                                                        |
| `release <tag>`                   | `Client.listViews`, `Client.pull`, `Client.createReleaseWithOutcome`                                                                                                                                                                            | `GET /repos/:name/views`, `GET /repos/:name/pull`, `POST /repos/:name/releases`                                                                                                                                                | `exists`, `stale`, `forbidden`, `bootstrap_required`                                                                                                                             |
| `releases [tag]`                  | `Client.listReleases` / `Client.getRelease`                                                                                                                                                                                                     | `GET /repos/:name/releases`, `GET /repos/:name/releases/:tag`                                                                                                                                                                  | `not_found`, `invalid_record`                                                                                                                                                    |
| `policy`                          | `Client.getPolicy`                                                                                                                                                                                                                              | `GET /repos/:name/policy`                                                                                                                                                                                                      |                                                                                                                                                                                  |
| `policy set`, `policy clear`      | `Client.getPolicy` (text mode only), `Client.setPolicy`                                                                                                                                                                                         | `POST /repos/:name/policy`                                                                                                                                                                                                     | `not_owner`, `stale`                                                                                                                                                             |
| `schedule-reveal <path>`          | `Client.scheduleReveal`                                                                                                                                                                                                                         | `POST /repos/:name/reveals`                                                                                                                                                                                                    | `not_owner`, `stale`                                                                                                                                                             |
| `reveal <path>`                   | `Client.reveal`                                                                                                                                                                                                                                 | `POST /repos/:name/reveals/:object`                                                                                                                                                                                            | `not_owner`                                                                                                                                                                      |
| `veto <op>`                       | `Client.listReviewers` (when not the owner, or with `--grant`), `Client.pushVetoes`, `Client.reviewHistory`                                                                                                                                     | `GET /repos/:name/reviewers`, `POST /repos/:name/vetoes`, `GET /repos/:name/vetoes`                                                                                                                                            | review codes, `veto_limit_exceeded`                                                                                                                                              |
| `veto withdraw <id>`              | `Client.withdrawVeto`, `Client.reviewHistory`                                                                                                                                                                                                   | `POST /repos/:name/veto-withdrawals`, `GET /repos/:name/vetoes`                                                                                                                                                                | review codes                                                                                                                                                                     |
| `reviewer grant`                  | `Client.grantReviewer`, `Client.reviewHistory`                                                                                                                                                                                                  | `POST /repos/:name/reviewers`, `GET /repos/:name/vetoes`                                                                                                                                                                       | `not_owner`, review codes                                                                                                                                                        |
| `reviewer list`                   | `Client.listReviewers`, `Client.reviewHistory`                                                                                                                                                                                                  | `GET /repos/:name/reviewers`, `GET /repos/:name/vetoes`                                                                                                                                                                        |                                                                                                                                                                                  |
| `reviewer revoke`                 | `Client.revokeReviewer`, `Client.reviewHistory`                                                                                                                                                                                                 | `POST /repos/:name/reviewer-revocations`, `GET /repos/:name/vetoes`                                                                                                                                                            | `not_owner`, review codes                                                                                                                                                        |
| `grant <did>`                     | `Client.grant`, then `Client.push` to share keys                                                                                                                                                                                                | `POST /repos/:name/grants`, `POST /repos/:name/push`                                                                                                                                                                           | `not_owner`, `revoked`                                                                                                                                                           |
| `grants [did]`                    | `Client.listGrants` / `Client.grantBudget`                                                                                                                                                                                                      | `GET /repos/:name/grants`, `GET /repos/:name/grants/:agent/budget`                                                                                                                                                             | `forbidden`, `not_found`, `budget_storage_unavailable`                                                                                                                           |
| `revoke <did>`                    | `Client.listViews`, `Client.pull`, `Client.syncPendingReveals`, `Client.revoke`                                                                                                                                                                 | `GET /repos/:name/views`, `GET /repos/:name/pull`, `POST /repos/:name/reveals/pending`, `POST /repos/:name/revoke`                                                                                                             | `not_owner`                                                                                                                                                                      |
| `reputation <did>`                | `Client.reputation`                                                                                                                                                                                                                             | `GET /reputation/:did`                                                                                                                                                                                                         | `malformed`                                                                                                                                                                      |
| `reputation export <did>`         | `Client.exportReputation` (pages of `exportReputationPage`)                                                                                                                                                                                     | `GET /reputation/:did/export`                                                                                                                                                                                                  | pagination codes                                                                                                                                                                 |
| `reputation import`               | `Client.importReputation`; with `--from`, first `Client.exportReputation` on the source                                                                                                                                                         | `POST /reputation/import` (`GET /reputation/:did/export` on the source)                                                                                                                                                        | `forbidden`, `archive_too_large`, `contribution_limit_exceeded`, `field_too_large`                                                                                               |
| `triage`                          | `probeServerVersion` for each configured server                                                                                                                                                                                                 | `GET /version` (sent without the protocol header)                                                                                                                                                                              | none: any answer is recorded                                                                                                                                                     |
| `hub login [url]`                 | `HubClient.startLink`, `HubClient.completeLink`                                                                                                                                                                                                 | `POST /api/hub/link/start`, `POST /api/hub/link/complete`                                                                                                                                                                      | hub codes: `authorization_pending` (handled), `expired_token` (`expired`)                                                                                                        |
| `hub migrate`                     | `Client.clone`, `Client.listViews`, `Client.listViewsPage`, `Client.pull` on the source; `HubClient.resolve`, `prepare`, `issue`; `HubMigration.status`, `open`, `evidence`, `finish`, `missing`, `putMany`, `patches`, `verifyNext`, `cutover` | source: `GET /repos/:name/views`, `GET /repos/:name/pull`; hub: `POST /api/trusted/:org/resolve`, `POST /api/trusted/:org/:repo/migrate/prepare`, `POST /api/trusted/:org/issue`, `POST /api/trusted/:org/:repo/migrate/:step` | hub codes such as `update_cli`, `not_found`                                                                                                                                      |
| `hub status`                      | `HubClient.resolve`, `issue`, `HubMigration.status`                                                                                                                                                                                             | `POST /api/trusted/:org/resolve`, `POST /api/trusted/:org/issue`, `POST /api/trusted/:org/:repo/migrate/status`                                                                                                                | hub codes                                                                                                                                                                        |
| `hub rollback`                    | `HubClient.resolve`, `issue`, `HubMigration.rollback`                                                                                                                                                                                           | `POST /api/trusted/:org/resolve`, `POST /api/trusted/:org/issue`, `POST /api/trusted/:org/:repo/migrate/rollback`                                                                                                              | hub codes                                                                                                                                                                        |
| `hub agent`, `hub agent --renew`  | `HubClient.resolve`, then `issueAgentCredential` / `renewAgentCredential` (`@thaddeus.run/mcp`), which call `openSession` (`@thaddeus.run/workspace`)                                                                                           | `POST /api/trusted/:org/resolve`, `POST /api/trusted/:org/issue`                                                                                                                                                               | the authority's issue codes (`not_a_member`, `scope_denied`, `wrong_service`, ...)                                                                                               |
| `mcp` (each tool)                 | the `WorkspaceClient` method of the same name (`@thaddeus.run/workspace`)                                                                                                                                                                       | `POST <url>/:repo/workspaces/<call>`, `POST <url>/:repo/workspaces/:id/<call>`                                                                                                                                                 | the workspace codes in [the agent guide](agent-guide.md), as tool results                                                                                                        |

These commands reach no Thaddeus server: `identity init`, `whoami`, `use`,
`help`, `version`, `status`, `show` and `diff` without a remote view, `log`,
`query`, `why`, `history`, `vetoes`, `store-copy`, `store-inventory`,
`store-verify`, `hub logout`, and `serve` (which is the server). `update` reads
GitHub's release API, not a Thaddeus server.

## Using the helpers in a new command

`packages/cli/src/json.ts` exports what a command needs:

- `wantsJson(args)` and `withoutJsonFlag(args)`: `run()` already strips `--json`
  before a command parses its flags, so commands never declare it.
- `printJson(out, value)`: one value on one line.
- `CliError(code, message, { exit, status, details, stream, text })`: throw it
  for a failure with a stable code. `run()` prints it as text (on `stream`, the
  way the command printed it before) or as the envelope.
- `usageError(message)`: a `usage` failure with exit 2.
- `errorBody(error)` and `errorEnvelope(error)`: classify any thrown value, as
  described in "The error envelope".
- `CLI_ERROR_CODES`: the CLI's codes and their meaning, the source of the table
  above.

Inside `run`, a command receives `json`, `out` (text: stdout, or stderr in JSON
mode), `err` and `emit` (the JSON value). It calls `emit` once with its result,
or once per line for a stream, and throws a `CliError` to fail.
