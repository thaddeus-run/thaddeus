# @thaddeus.run/cli

The **Thaddeus** CLI — `thaddeus` (alias `thad`).

```sh
thaddeus serve --data ./srv-data &       # run a server
thaddeus identity init                   # create a self-owned identity
thaddeus create http://localhost:4000 me/notes
thaddeus clone http://localhost:4000 me/notes ~/notes
cd ~/notes && echo "# notes" > readme.md && thaddeus push
```

A git-like client over the untrusted remote: edit files on disk, then upload and
owner-sign shared updates. Pulls verify complete signed head history and exact
operation closure before moving a working view. Repository content crypto is
client-side; your identity seed lives in `~/.config/thaddeus/`. An optional
server reputation attester is a separate host-security role described below.

## Commands

| Command                                                                  | Description                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------ |
| `identity init [--force]`                                                | Create a self-owned `did:key` identity                 |
| `init <name> [--server URL]`                                             | Adopt the current directory using an existing identity |
| `create <repo> [--server URL]`                                           | Create a repo on a server                              |
| `clone <repo> [dir] [--server URL] [--owner DID]`                        | Clone and pin a signed head chain                      |
| `pull [--bootstrap-head]`                                                | Verify and fetch signed remote changes                 |
| `status`                                                                 | Show working-tree changes                              |
| `log [--path <path>] [--since <ISO>] [--until <ISO>]`                    | Read local history for a file or the whole branch      |
| `diff --from <name> --to <name> [--tags] [path...]`                      | Compare branches or signed release tags                |
| `next <tag>`                                                             | Find the first changes after a release                 |
| `push [--no-land]`                                                       | Commit/upload; owner-sign the landing                  |
| `land`                                                                   | Owner-land uploaded commits                            |
| `grant <did> [--paths a,b] [--max-changes N] [--max-changes-per-hour N]` | Grant push rights to a DID/agent                       |
| `revoke <did>`                                                           | Revoke a previously granted delegation                 |
| `grants`                                                                 | List active grants for this repo                       |
| `policy [set\|clear]`                                                    | Show or select repo land policy                        |
| `query <kind> ...`                                                       | Query history and the semantic graph                   |
| `watch [symbol] [--kind <event>]...`                                     | Stream remote semantic changes                         |
| `schedule-reveal <path> --at <ISO>`                                      | Make committed content public later                    |
| `reveal <path>`                                                          | Trigger a due public reveal                            |
| `reputation <did>`                                                       | Show trusted/untrusted reputation                      |
| `reputation export <did> [--output path]`                                | Export a public reputation archive                     |
| `reputation import <path\|->` / `import --from URL`                      | Import or directly copy your archive                   |
| `serve [--port 4000] [--data DIR] [--attestation-aws-kms-key-arn ARN]`   | Run a durable server                                   |
| `hub login\|logout\|migrate\|status\|rollback`                           | Move a repository into a hub                           |

Set a default server with `thaddeus use <url>`, or select one for a command with
`--server URL`. The explicit positional forms `create <server> <repo>` and
`clone <server> <repo> [dir] [--owner DID]` also remain supported.

## JSON output for scripts and agents

Every command takes `--json`. Stdout then carries exactly one JSON value (JSON
Lines for `watch`, `serve`, `hub login` and `hub migrate`), text a person would
read goes to stderr, and a failure prints
`{"error":{"code":"...","message":"...","status":...}}` with a stable code.
[JSON output and error codes](../../docs/cli-json.md) lists each command's
shape, every error code, and the SDK method and HTTP route behind each command.

## Signed remote heads

`push -m` and `rename -m` accept an explicit signer declaration:

```sh
thaddeus push -m "make greeting welcoming" --actor-kind agent:demo@0.1.10-alpha
thaddeus rename refresh refreshToken -m "clarify the name" --actor-kind agent:demo@0.1.10-alpha
```

Use `human` or `agent:<name>@<version>`. An explicit `--actor-kind` requires a
nonblank message and is validated before any source or metadata changes.
Omitting it keeps the `human` default, including for delegated collaborators.
This signed declaration describes the explanation's signer, who can differ from
the operation's author. It neither proves agent execution nor grants write or
review authority. Retrying an uploaded but unlanded operation with a new message
appends another claim and preserves earlier claims and signatures.

`create` signs an empty `main` genesis. `clone` verifies the complete signed
chain and pins its owner; use `--owner did:key:...` when you have an owner DID
through another trusted channel. Without it, the first valid owner is trusted on
first use. Every later pull rejects an owner change, rollback, conflicting
history, broken link, or a bundle that omits or injects operations.

Unsigned legacy views fail closed. Their owner can migrate a clean, not-ahead
working copy with `thaddeus pull --bootstrap-head`; it signs the copy's saved
base, never the server's raw view pointer or unpublished local heads.

## Move a repository into a hub

```sh
thaddeus hub login                       # link this machine's key
thaddeus hub migrate http://localhost:4000 me/notes --to acme/notes
thaddeus hub status acme/notes
thaddeus hub rollback acme/notes         # asks first; --yes skips it
thaddeus hub logout                      # forget the link, keep the identity
```

`hub login [url]` links your identity's key to an account on a hub (default
`https://hub.thaddeus.run`; plain http only on `localhost` or `127.0.0.1`). It
prints a code to approve in the browser and saves the link in
`~/.config/thaddeus/hub.json`.

`hub migrate` moves a repository you own from a keyless server into an
organization on the hub. Files are decrypted on your machine and sent to the
hub, which stores them under its own keys. It prints one line per 100 files; if
it stops partway, run it again and it sends only the files the hub lacks.
`hub rollback` withdraws the repository again. The keyless source is never
changed, so it stays the only copy.

## Server request limits

`thaddeus serve` accepts request bodies through 16 MiB by default. Override the
inclusive limit with `--max-request-body-bytes N`; values must be positive
integers no greater than `Number.MAX_SAFE_INTEGER - 1`. Invalid values stop
startup before the listening socket opens. The container entrypoint exposes the
same setting as `THADDEUS_MAX_REQUEST_BODY_BYTES`.

Archive, contribution, logical-field, page item/byte, and cursor session limits
are configurable with `--max-reputation-archive-bytes`,
`--max-reputation-contributions`, `--max-field-bytes`, `--default-page-size`,
`--max-page-size`, `--max-page-response-bytes`, `--pagination-cursor-capacity`,
and `--pagination-cursor-ttl-ms`. Matching `THADDEUS_*` variables are available
in the container. Repo, view, release, grant, pull, reveal, and reputation
commands continue to show complete results by draining server pages.

Durable replay protection retains up to 100,000 live signed-request nonces by
default. `--replay-nonce-capacity N` accepts positive decimal integers through
1,000,000. `--request-skew-ms N` narrows timestamp acceptance from the
300,000-ms default/protocol ceiling down to 1 ms. The container equivalents are
`THADDEUS_REPLAY_NONCE_CAPACITY` and `THADDEUS_REQUEST_SKEW_MS`. Invalid,
fractional, signed, whitespace-padded, notation, unsafe, zero, or over-limit
values stop startup before a listener opens.

## Reputation attestation

Production servers attest with an exact AWS KMS key ARN:

```sh
thaddeus serve --data ./srv-data \
  --attestation-aws-kms-key-arn arn:aws:kms:eu-west-1:123456789012:key/... \
  --attestation-rate-limit 20 \
  --trust-host did:key:z6Mk...
```

Startup validates that the ARN names an enabled, AWS-origin, customer-managed
Ed25519 `SIGN_VERIFY` key before opening the HTTP port. The default credential
chain supports short-lived Fly/AWS workload identity. The process receives no
private signing key bytes, although its IAM authorization to request signatures
is security-sensitive. `serve --host` instead loads the local identity seed and
is retained only for development; it is mutually exclusive with KMS and prints a
warning.

`--trust-host` is an exact, repeatable DID allowlist, not a web of trust. The
active attester is added automatically. All valid proofs remain visible, but
gates count one event per `(subject, repo, kind, ref)`, regardless of timestamp
or how many trusted hosts signed it. Hosts do not attest owner-authored merges
into the owner's repository. Merge and release issuance shares a durable
per-subject rolling-hour cap of 20; `--attestation-rate-limit 0` disables
issuance and values above 20 are rejected. These controls do not eliminate
colluding allowed hosts or Sybil identities, and the current proof cannot
reconstruct historical repository ownership independently. `--min-merges`
installs a reputation gate only when the effective trust set contains an
explicitly allowed host or the active local/KMS attester. With no trust source,
the server retains proofs for audit but does not install an unusable gate.

Ordinary hosting still has no repository decryption keys. Timed reveal is a
deliberate exception: the server temporarily handles a deliberately publishable
content key through the world-known public identity seed.

## Query the committed branch

```sh
thaddeus query why <op>                          # signed provenance
thaddeus query touched-since 2026-07-01          # time-window history
thaddeus query by did:key:z6Mk... --since 2026-07-01
thaddeus query callers refreshToken              # live semantic callers
thaddeus query references refreshToken           # live use sites
```

All query forms accept `--json`. They run locally over the current committed
branch, include only code your identity can decrypt, and never pull, commit, or
include dirty disk edits. `thaddeus why <op>` remains a compatibility alias.

## Watch remote semantic changes

```sh
thaddeus watch [symbol] [--kind <event>]... [--interval <duration>] [--json]
```

`watch` polls this working copy's remote branch. Its initial pull establishes a
silent baseline; later events are one line each in text mode or one
`SemanticEvent` per line in JSON mode (JSONL). Repeat `--kind` to select
`defined`, `removed`, `renamed`, `moved`, or `references-changed`. The optional
symbol may be a current name, stable id, or unique id prefix, and continues to
follow that stable id through signed remote renames. The interval defaults to
`2s` and accepts `ms`, `s`, or `m` durations of at least `100ms`.

The watcher pulls public ciphertext through the existing atomic pull route into
an isolated in-memory mirror. It derives semantic events locally, bounded by the
content your identity can decrypt, and never updates or cleans checked-out files
or the durable working-copy store. Run `thaddeus pull` explicitly when you want
to update the working tree. Transient polling errors are reported and retried;
Ctrl-C exits cleanly.

## Timed public content

```sh
thaddeus schedule-reveal announcement.md --at 2030-01-01T00:00:00Z
thaddeus reveal announcement.md # optional manual trigger; cannot release early
```

The owner creates a future-dated public capability locally; the server stores it
outside ordinary pulls and promotes it automatically when due. A fresh clone can
then read the content without a grant. Because the public identity is
well-known, this opts into trusting the selected host as embargo custodian for
the scheduled file; the current membrane is store-honest, not trustless. These
commands reveal committed file content—the path and operation metadata are
already visible on the ciphertext mirror—and ignore dirty disk edits.

## Collaboration example

```sh
# Owner: grant a teammate scoped push rights on src/**
thaddeus grant did:key:z6Mk… --paths 'src/**'

# Teammate: clone, edit, and upload signed operations
thaddeus clone http://localhost:4000 proj ~/proj
cd ~/proj && mkdir -p src && echo "fn main() {}" > src/main.rs && thaddeus push
#   owner signature required to publish; uploaded head IDs: 8c4d…

# The owner reviews the uploaded heads and signs the landing. Delegation scope,
# budget, conflict, provenance, veto, and reputation policy run at that landing.
# A delegate cannot create a shared branch or land independently.

# An upload outside the grant is accepted as content but cannot pass owner land:
echo "oops" > README.md && thaddeus push
#   owner signature required to publish; uploaded head IDs: 1ae2…

# Owner: revoke to cut off further pushes
thaddeus revoke did:key:z6Mk…
```

> **Status: spike.** Online, full-set sync (see the CLI design spec).

`thaddeus serve` also accepts `--max-repositories`, `--max-objects`,
`--max-object-bytes`, `--repository-creation-limit`, `--object-creation-limit`,
and `--creation-window-ms`. These per-owner budgets persist across restart. See
[durable quota defaults and operational details](../../docs/repository-quotas.md).

## Initialize an existing project

Create your identity once with `thaddeus identity init`. In your existing
project, run `thaddeus init acme/web --server http://localhost:4000`, inspect
`status` and `diff`, then `push -m "initial import"`. Init preserves files in
place and creates empty signed main; included files remain uncommitted until
push. Server choice is explicit or comes from `thaddeus use`.

The root `.thaddeusignore` wins; otherwise init seeds it once from `.gitignore`.
With neither, only built-in metadata and dependency exclusions apply. Nested
ignore files are not read, and `.env` needs an explicit ignore rule. Empty
directories, symlinks and special files stay on disk but are not tracked.

Bare `init` no longer creates identity. Rotation is explicitly
`thaddeus identity init --force`. Repository init never creates or changes a
seed. Same-repository re-init succeeds, while conflicting or nested roots fail.
If a remote create is interrupted, init rolls back its local artifacts and
prints a retry command; it never deletes the remote. Recovery requires the same
identity and an empty unchanged remote. See
[getting started](../../docs/getting-started.md) for the full first-run and
recovery flow.
