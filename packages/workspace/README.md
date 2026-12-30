# @thaddeus.run/workspace

Remote workspaces for a trusted Thaddeus service. An agent opens a workspace on
one version of a repository, reads and edits files through signed calls, and
never holds a checkout.

A workspace points at an immutable base revision and stores only the paths it
changed. Everything else is read from the base's own sealed files, which every
workspace on that base shares. Opening a workspace reads one head record and
writes metadata and two index entries, whatever the repository holds.

- `Workspaces` is the service. Each edit commits as one journal entry in the
  tenant's publication sequence. The service acknowledges it once the entry is
  visible in the journal. An edit can name the content it expects a path to hold
  and is refused as `stale_write` when the workspace holds something else.
- `createWorkspaceHandler` serves the calls over HTTP as a `fetch` handler.
  `callWorkspace` is the same dispatch without HTTP, for a host with its own
  transport.
- `WorkspaceClient` is the agent's side. It signs every request with the agent's
  key, so the credential token is no bearer secret.

```ts
import { Identity, ready } from '@thaddeus.run/identity';
import {
  openSession,
  WorkspaceClient,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';

// A member opens a session for an agent key it runs. The address is the
// host's prefix and then the tenant.
await ready();
const agent = Identity.create();
const url = 'https://service.example/api/acme';
const session = await openSession({
  url,
  tenant: 'acme',
  service: serviceDid,
  principal: member,
  subject: agent.did,
  grants: [{ repo: 'web', scopes: ['read', 'edit'], paths: ['src/**'] }],
});

// The agent works with its own key from here on.
const client = new WorkspaceClient({
  url,
  tenant: 'acme',
  repo: 'web',
  key: agent,
  token: session.token,
  covered: { paths: ['src/**'] },
});
// A retry id the agent keeps: the same create sent again, after a lost
// answer, returns this workspace and opens no second one.
const ws = await client.create({ name: 'fix-login', retry: 'fix-login-1' });
const file = await client.readFile(ws.id, 'src/auth.ts');
await client.patch(ws.id, [
  {
    path: 'src/auth.ts',
    expect: file?.contentId,
    edits: [{ find: 'timeout = 30', replace: 'timeout = 60' }],
  },
]);
const found = await client.query(ws.id, { text: 'timeout' });
```

## Calls

| Call           | Scope             | What it does                                           |
| -------------- | ----------------- | ------------------------------------------------------ |
| `session`      | the one it names  | Says what the credential may do right now              |
| `create`       | `edit`            | Opens a workspace on a view's version                  |
| `list`         | `read`            | The workspaces the caller's key owns or is a member of |
| `get`          | `read`            | Base, sequence, changed-path count and access          |
| `suspend`      | `read` and `edit` | Pause at a saved position and release the worker       |
| `resume`       | see below         | Reopen that revision, optionally on a fresh worker     |
| `discard`      | `edit`            | Retire the live workspace and release its worker       |
| `sync`         | `read`            | Journal entries after an acknowledged position         |
| `files`        | `read`            | The files in path order, a page at a time              |
| `changes`      | `read`            | The paths that differ from the base                    |
| `read`         | `read`            | Files, whole or in slices, at most 8 MiB a call        |
| `write`        | `edit`            | File edits with exact bytes, as one transaction        |
| `patch`        | `edit` and `read` | Text or structured edits, as one transaction           |
| `edit-targets` | `read`            | Symbols and preconditions for a structured edit        |
| `query`        | `read`            | Lines that hold a text, a page at a time               |
| `members`      | `read`            | Who the workspace is shared with                       |
| `share`        | `edit`            | Replaces who it is shared with, for its owner          |
| `update-base`  | `edit`            | Signals a safe boundary or resolves a paused update    |
| `conflicts`    | `read`            | Inspects three file versions and recorded decisions    |
| `checkpoint`   | `edit`            | Names what the workspace holds now                     |
| `checkpoints`  | `read`            | The checkpoints in order, with their proposals         |
| `snapshot`     | `read`            | Verified lookup, read, list and grep at one checkpoint |
| `propose`      | `edit`            | Offers a checkpoint for landing on its base's view     |
| `queue`        | `read`            | Current gates and outcomes for proposed checkpoints    |
| `record-check` | `execute`         | Report a required check on the standalone service      |
| `approve`      | `review`          | Records signed evidence for the proposed checkpoint    |
| `coordinate`   | see below         | Resolve and land a batch on the standalone service     |
| `land`         | `integrate`       | Makes a proposed checkpoint the view's next version    |

`openSession` and `closeSession` issue and revoke the credential a session is.
Every call has a bound, listed in `src/limits.ts`. A call that names more files,
edits or members than its bound is `malformed`. One over a byte bound is
`too_large`. A listing answers a page with a cursor. A `query` page opens at
most 8 MiB. A file that holds more than that is not searched, and the answer
names it under `skipped`. To search it yourself, fetch it whole with `readFile`
or a slice at a time with `read` and an `offset`.

`files`, `changes` and `query` answer `next`, where the next page starts, or
`null` after the last one. Pass it back as `after` as it is, whole. For `files`
and `changes` it is a path, or a place in the base (`{ position }`) when the
page ended at a path the caller may not read, so a cursor never names such a
path. For `query` it is `{ path, line }`, `{ path }` or `{ position }`: the line
says where in a file the page stopped, and a cursor passed back without it skips
the rest of that file. A page can be empty and still name a next one. After a
base advance, position cursors also carry the base version. An old position
returns `stale_result`. Restart the listing from the first page.

## Revocation during a request

A save, checkpoint or landing competes with revocation for the same durable
slot. If revocation wins, the revoked caller cannot commit. Sealed files staged
before the decision do not change the workspace. If the change wins, it stays
committed even if a revocation stops the reply. A service can finish an
interrupted journal copy after restart. With fresh authority, send the same
request and retry ID to learn the outcome.

The service checks access on each request, including every page, subscription
poll and delivery made entirely from cache hits. `callWorkspace` checks the
credential again before returning a result, including a retry receipt or
conflict details. Key custody refreshes authority after the plaintext audit.
HTTP replies are `private, no-store`. A response that passed its final check can
arrive after revocation. Downloaded files and client caches can still contain
plaintext.

See [what revocation stops](../authority/README.md#what-revocation-stops) for
worker inputs and the difference between closing a session and revoking a DID.
During migration the legacy repository keeps its own grants. Run
`thaddeus revoke <did>` there to end a grant and rotate readable objects. Check
the skipped and rejected counts. Rotation cannot erase earlier copies, and
neither service revokes access in the other.

## Version checks and sharing

The key that creates a workspace owns it, and no other key reaches it until the
owner shares it. `share` gives each member `read`, `edit` or both over the path
patterns the owner names. A member is also bound by its own credential, so it
reaches the paths both allow. A workspace the caller cannot reach answers
`not_found`, the same as one that does not exist.

An edit says what it expects with `expect`: a content id, or `null` for no file.
A write can name the sequence it was made at with `expect: { seq }`. A shared
workspace refuses a write that names no sequence and leaves any of its edits
without an `expect`, so the last writer never silently wins. The second of two
writers to one path gets `stale_write` with what the path holds now:

```ts
try {
  await client.write(ws.id, [
    { kind: 'write', path: 'src/a.ts', bytes, expect: seenContentId },
  ]);
} catch (error) {
  if (error instanceof WorkspaceRefusal && error.code === 'stale_write') {
    // error.details.conflicts: [{ path, expected, actual }]
  }
}
```

## Resume after a disconnect

The standalone trusted service accepts signed requests to
`POST /<tenant>/<repo>/workspaces/<id>/sync`. Keep the last position you applied
for each workspace. A write returns `seq` and `entry`. For a snapshot from
`get`, use `{ seq: status.seq, entry: status.head }`. Start with
`{ seq: 0, entry: null }` only if you have the opening base.

```ts
const page = await client.sync(ws.id, { after: saved, limit: 50 });
for (const { seq, changes, baseUpdate } of page.entries) {
  console.log(seq, changes, baseUpdate?.state);
}
```

A page holds up to 1,000 entries and 1,000 path changes. Replay updates content
IDs. Apply each visible path's change in order, checking its `before` ID against
your copy. An empty list still advances the sequence.

Membership can change without a journal entry. Before saving each page, even an
empty one, call `client.get(ws.id, page.through)`. Compare its `membersVersion`
and `access` with the values saved alongside the snapshot. If either changed, or
you changed credentials or path filters, discard the page and refresh the
snapshot. A newly granted path might have no recent edits to replay. If access
was revoked, stop using that snapshot.

Save the new IDs and `page.through` together. Pass that position as `after`
while `page.more` is true. After a lost reply, resume from the last position you
saved. Retry a lost write with its original inputs and retry ID.

Only `updateBase` can move the base. For a pause, the owner can inspect
`client.conflicts(ws.id, { seq })`. A base advance ends the page with
`changes: null`. Refresh the snapshot then, or when access changes.

1. Call `const status = await client.get(ws.id, page.through)`.
2. Collect the live `files` pages and any `read` results you need. If any
   response has a different `seq` than `status.seq`, discard the partial
   snapshot and restart at step 1.
3. Call `get` again. Restart if `seq`, `head`, `membersVersion` or `access`
   changed while you read the files.
4. Save the snapshot with its access, membership version and
   `{ seq: status.seq, entry: status.head }`. For example, a base advance at 2
   followed by a save at 3 gives you a snapshot and cursor at 3, even if replay
   stopped at 2.

Pass the position as `expect: { seq, entry }` to guard the next write, patch,
checkpoint, or base update. A stale writer gets HTTP 409 `stale_write`.
`client.get(ws.id, saved)` and `sync` return HTTP 409 `missing_state` if the
service cannot match your position. A damaged journal returns HTTP 500
`invalid_record`. Keep local edits and reconcile the histories before writing
again. Autosave checks its stored position on a clean reopen and keeps pending
requests bound to the position they started from.

## Virtual filesystem and selective materialization

For editors, agents and execution workers that want a pinned copy-on-write
handle without copying the repository per workspace, open a virtual store from
the same `WorkspaceClientOptions`:

```ts
import { virtualStore } from '@thaddeus.run/workspace';
import { createFolderAdapter } from '@thaddeus.run/workspace/folder';

const store = virtualStore(options);
const repo = await store.open('acme/web');
const view = await repo.checkout(
  { view: 'main' },
  { copyOnWrite: true, retry: 'open-1' }
);
const {
  files: [file],
} = await view.read({ path: 'src/api.ts' });
const saved = await view.patch(
  [
    {
      path: file.path,
      expect: file.contentId ?? undefined,
      edits: [{ find: 'return 1', replace: 'return 2' }],
    },
  ],
  { retry: 'edit-1', expect: view.at }
);
const next = await repo.workcopy(view.workspace);
if (next.at.entry !== saved.entry) throw new Error('review intervening saves');
const { snapshot } = await next.snapshot('candidate', {
  retry: 'checkpoint-1',
  expect: next.at,
});

const adapter = createFolderAdapter({ client });
const folder = await adapter.materialize(snapshot, ['src/api.ts']);
try {
  // Run a tool against folder.root bound to folder.binding.
} finally {
  await folder.dispose();
}
```

`store.open` matches `<tenant>/<repo>` against the credential and verifies
`read` file authority (symbol-only credentials are refused). `Workcopy` pins one
observed `{ seq, entry }`, base, membership version and access view: live
`read`, `list` and `grep` discard results with `stale_result` if any of them
change, and `write`, `patch` and `snapshot` forward the caller's saved
`{ retry, expect }` guard unchanged for atomic CAS and idempotent replay after a
lost reply. `write(path, new Uint8Array(0), guard)` creates an empty file and
`write(path, null, guard)` writes a tombstone hiding any base file.

`repo.snapshot(id, checkpoint)` and `view.snapshot(name, guard)` return an
immutable `VfsSnapshot` backed by the signed `snapshot` route. Before returning
metadata or bytes, the service verifies the checkpoint record, signed base head
chain, journal replay, change list and full-tree revision, and rechecks current
access and membership before opening bytes and before returning a page. Later
edits, base updates or workspace discard do not invalidate an existing
checkpoint snapshot; losing access or revoking the credential refuses the next
page.

`@thaddeus.run/workspace/folder` is a separate worker-only entry so the default
`@thaddeus.run/workspace` SDK loads without host filesystem APIs.
`FolderAdapter` validates every requested path up front (rejecting empty lists,
duplicates, unsafe segments, case/Unicode folding collisions and
file-versus-directory conflicts), streams one bounded reply at a time into a
private `0o700` staging directory without following symlinks, checks each file's
byte count and BLAKE3 content ID, rechecks `execute` authority when configured,
and renames the staging directory into place only on complete success. Any
failure removes the staging directory and exposes nothing. Each run receives its
own isolated directory and `ExecutionBinding` (`tenant`, `repo`, `workspace`,
`checkpointId`, `checkpointName`, `revision`, `files`); tool output stays local
until an explicit, guarded save.

Explicitly unsupported filesystem behavior (`UNSUPPORTED_FILESYSTEM_BEHAVIOR`):

- `automatic-writeback`: local edits inside a materialized directory are never
  pushed back automatically.
- `device-files`: block/character devices, FIFOs and sockets are unsupported.
- `symlinks` and `hardlinks`: symlinks are never created or followed, and runs
  never share writable files via hardlinks.
- `permission-tracking`: POSIX mode bits, ownership, ACLs and xattrs are not
  tracked.
- `file-locks`: `flock`/`fcntl` locks are host-local and not coordinated across
  workers.
- `file-watching`: OS file watch events do not observe remote workspace writes.
- `credential-mounting`: credentials are never written into the materialized
  directory.

## Read selected files at one revision

Use a trusted service with delivery v1 enabled. Pin its HTTPS URL, signing DID,
tenant and repository in your configuration. Plain HTTP is allowed on loopback
for local development. The client never falls back to a keyless pull.

```ts
const { at } = await client.files(ws.id, {
  projection: 'delivery-v1',
  at: 'current',
  limit: 1,
});
const selection = await client.deliver({
  service,
  at: ['workspace', ws.id, at.seq, at.entry, at.membersVersion],
  paths: ['src/main.rs', 'src/lib.rs'],
});
const bytes = selection.read('src/main.rs'); // null if authorized but absent
```

The projection returns only readable `[path, contentId]` pairs. Continue with
the same `at` and prefix and pass `next` as `after` until it is null. To read a
retained version use `['view', 'main', 2]`. Use `['latest', 'main', null]` to
require a stationary head, or `['checkpoint', ws.id, 1]` for a checkpoint. The
first manifest resolves the pin. The client reuses it across batches, verifies
receipts and requests missing bytes in ranges totaling at most 8 MiB per call. A
changed pin returns `stale_result`. Rediscover before starting a new read.

The client keeps verified bytes in memory by default. Supply a private
`DeliveryCache` for durable resume. Serialize writers to the same selection,
encrypt shared storage and clear it on sign-out. The folder command supplies a
disk cache under `.thaddeus`. Its JSON output counts distinct downloaded
objects, plaintext bytes and verified cache hits.

## Work in a sparse local folder

Keep the credential outside the folder. Start in an empty directory and quote
the path patterns so the shell leaves them alone.

`issueAgentCredential` defaults to `folderProtocol: 'delivery-v1'` for
standalone services. For a service exposing only signed workspace calls, select
`folderProtocol: 'workspace-v1'` at issuance. `thaddeus hub agent` selects that
mode. Older credential files without this field also use workspace calls. They
read one file at a time and restart a partial file from zero. The CLI chooses
the protocol before discovery and never switches after a failed request.

```sh
thaddeus folder pull "$workspace" work 'src/**' README.md --credential agent.json
# Edit, remove or rename files in work/src.
thaddeus folder pull "$workspace" work 'docs/**' --credential agent.json
thaddeus folder checkpoint "$workspace" work ready --credential agent.json
```

Select exact paths, a directory with `/**`, or `'**'` for every readable file.
Each pull adds to the selection. Omit paths to refresh it. For a known tree,
pass `--revision <id>`. The service refuses a different current revision. It
does not reconstruct an older tree. With whole-repository access this ID matches
a checkpoint at the same position. With restricted access the ID covers only
readable files, including those outside the selection.

A delivery-v1 pull lists readable paths at one journal position and fetches
signed manifests for up to 200 paths each. It rechecks every manifest and the
readable revision before installing files, even if every object was cached.
Repeat the command after a disconnect. The CLI resumes a partial file at its
last flushed offset if the manifest still matches. It checks each complete
object against its BLAKE3 ID before reuse. The cache and working files contain
plaintext. Revoking access prevents new requests and cannot recall old copies.
Keep the folder private and run one command at a time.

A pull preserves local edits and deletions. Paths that collide when folded to
lowercase or NFC are refused so folders behave the same across filesystems. If
both sides changed a file differently, save a copy of your edit elsewhere.
Restore the file to its last pulled contents or to the remote contents, pull
again, then reconcile your edit. The cache separates services, tenants,
repositories, cutovers, principals and holders.

A checkpoint saves selected edits as one write, up to 200 paths and 8 MiB. New
files follow the root ignore rules. Include both ends of a rename in the
selection. Unselected paths stay on the service. The checkpoint names the
**whole workspace**. If the journal moved, pull and review the changes first. A
save can succeed before naming fails. The CLI guards the name with the exact
entry it saved. After a lost reply, pull again and repeat the checkpoint with
the same name if the workspace is still at that entry.

For the signed API, pass `at: { seq, entry: head, membersVersion }` from `get`
to `client.files`. Add `revision` to require a known tree on the first page. Use
the returned `page.at` for every later page and as the third argument to
`client.read` or `client.readFile`. These calls sign the same path coverage and
check membership and the journal. A pinned `readFile` verifies the assembled
bytes. Older services reject the guarded request. Legacy clone, pull, and
history verification remain separate.

## Structured edits

The workspace service must load an analyzer. Local ThadHub enables the
TypeScript and JavaScript analyzer. The hosted build currently leaves it out, so
`edit-targets` there reports `unavailable`.

With a credential from `thaddeus hub agent`, save a file's symbols and the
revision at which you read them. Use a fresh retry id for each change. After a
lost reply, repeat the command with the same id and the same inputs.

```sh
thaddeus edit-targets "$workspace" src/auth.ts --credential agent.json > before.json
thaddeus rename refresh renew --at before.json --credential agent.json --retry rename-1
thaddeus edit-targets "$workspace" src/auth.ts --credential agent.json > after.json
printf '{ return 42; }' > body.txt
thaddeus edit-function renew body.txt --at after.json --credential agent.json --retry body-1
```

A name must identify one declaration in the file. Pass its full symbol id to
disambiguate. When renaming a private member, quote both names and keep the `#`
on each, as in `rename '#refresh' '#renew'`. Use `--declaration` to replace the
whole declaration at the same locator. Supply exactly the requested syntax,
including the braces of a block or the expression of an arrow function. The
command leaves the surrounding whitespace alone. These commands save to the
remote workspace. Checkpoint and land as for file edits. The legacy encrypted
working-copy form of `rename` still uses its signed Rust-style records.

The SDK's `client.editTargets(workspace, path)` and the MCP tool `edit-targets`
return the same answer. Repeat while `state` is `behind`. On a ready graph, use
`at` as `observed` and take the id, locator and declaration hash from
`file.symbols`. For example, with the original `refresh` symbol selected, this
changes its body and renames it in one save.

```ts
const { id, locator, declaration } = symbol;
await client.transaction(workspace, {
  retry: 'both-1',
  observed: at,
  steps: [
    {
      kind: 'edit-function',
      target: id,
      expect: { locator, declaration },
      part: 'body',
      text: '{ return 42; }',
    },
    { kind: 'rename-symbol', target: id, expect: { locator }, to: 'renew' },
  ],
});
```

Over HTTP and MCP send the same fields to `patch` in place of `files`. Steps run
in order. Interleave `write` with `path`, UTF-8 `text` and `expect`, `delete`
with `path` and `expect`, or `move` with `from`, `to` and `expect`. Expect the
current content id, or null for a new file. Target a symbol born earlier in this
transaction with `{ born: locator }`. One transaction takes up to 50 steps, 200
paths and 8 MiB of output including intermediate versions.

With file grants, the caller needs read access to the whole workspace and edit
access to every affected file. The service checks the observation, then checks
each target at the current head. A later caller joins a rename. A changed
function hash or locator fails with `stale_precondition`. Rename requires every
included TypeScript and JavaScript file to parse. The service refuses ambiguous
references and name conflicts. For generated references pass the generator's
output in `generated: [{ path, expect, text }]` on the rename. The service never
runs the generator. The result lists up to 200 mentions in comments and strings
per rename.

### Restrict an agent to selected symbols

Select full ids from a ready `edit-targets` result. On a service with the same
analyzer, issue the credential with the member's linked key.

```sh
thaddeus hub agent acme/web --out scoped.json --scope read,edit \
  --paths 'src/**' --symbols "$id" --at before.json
```

In the SDK, pass `symbols: { ...answer.analyzer, ids: [id] }` in the grant and
in the client's `covered` alongside `paths`. The service resolves the ids on the
full graph. Only matching declarations and permitted reference sites are
visible. Whole files, text searches and mentions remain private. A declared
rename or move keeps the id, subject to the new paths. An unknown, ambiguous or
unverified id or a different analyzer prevents the action.

Each structured step needs both read and edit permission for its target and
every path it changes. File steps, generated replacements and new declarations
addressed by birth locator require file grants. This also applies to a step that
creates or retires another identity. Renaming a container requires permission
for members whose locators change. For a symbol grant the service checks the
entire journal through the selected checkpoint before proposing, approving or
landing it. Journal entries that predate the identity checks require file
grants. `client.approve(workspace, name)` requires `review` and returns signed
evidence for that proposal only. Pass its id in `evidence` to `land`, which
requires `integrate`.

### Transaction records

The transaction record names the base and result revisions, analyzer and ordered
steps. Each edit replaces bytes `[start, end)` of the step's before image with
`[resultStart, resultEnd)` of its sealed after image. The inspector API with
`graph=1` returns the declared intent in `graph.intent`. Compare its position
with the last save before pairing it with the file patch.

To undo a structured save, send a new retry id, the current observation and
`revert: { seq, entry }` in place of `steps`. The inverse rename includes later
references. Supply regenerated content for every generated caller at the current
head, including any added since the rename. If two inverse renames reach the
same generated file, list its outputs in undo order. The first `expect` matches
the current file and the next matches the preceding output. A file step whose
content changed again conflicts. The original entry stays in the journal.

## Autosave

Use one autosave handle per editor. Open it before editing so it knows which
workspace sequence the edits start from. Opening with no pending edits calls
`get` to refresh that position and needs read access. Give it a private
directory outside the checkout. The local store holds unsent file bytes in
plaintext, with a checksum to detect damage. It holds no credentials.

```ts
import { FileBackend } from '@thaddeus.run/persist';

const saves = await client.autosave(ws.id, {
  store: new FileBackend(privateDirectory),
});
await saves.edit(
  'src/auth.ts',
  new TextEncoder().encode('export const timeout = 60;\n')
);
await saves.edit('src/old.ts', null); // delete
const point = await saves.checkpoint('raise timeout');
console.log(saves.state, point.journal, point.revision);
```

`edit` copies the bytes and resolves when the local store accepts the edit. The
timer starts with the first edit and normally flushes after 250 ms. Set
`delayMs` to change it. Within a batch the last edit to each path wins. The
client starts a new batch before exceeding 200 paths or 8 MiB of file bytes. Use
`await saves.flush()` to wait for the service without naming a checkpoint.

| `saves.state`  | What it means for this editor                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `unsaved`      | An edit is being staged, work awaits a retry, or local storage failed.                                      |
| `saving`       | A flush is in progress. More edits can still arrive.                                                        |
| `saved`        | The editor has no pending work. Its position is the one it opened or the last one the service acknowledged. |
| `checkpointed` | The service acknowledged a named checkpoint at that position and the editor has no pending work.            |

`saves.saved` gives the last known journal `seq` and `entry`, this editor's
acknowledged `clientSeq` and its checkpoint name, if any. Another editor can
advance the workspace. Use `client.get` to see where it stands now.

Use `saves.checkpoint(name)` on the handle that owns the pending edits. It
queues the name behind those edits, waits for each acknowledgment, then asks the
service to checkpoint exactly the resulting journal sequence. Later edits go in
a new batch. A checkpoint binds the base and content revision to the journal
entry whose hash covers the operations and the preceding entry. The lower level
`client.checkpoint` names only what has reached the service.

### Recovery and ordering

Reopen with the same store, URL, tenant, repository, signing key and workspace.
The timer resumes pending batches and checkpoint requests in order. A renewed
credential for that key works. The local store must support conditional writes.
Use one process at a time per local FileBackend directory and separate stores
for independent editors. A failed local write requires reopening the handle to
see which edits reached disk. Keep the editor buffer until `edit` resolves.

A failed timer flush leaves the error in `saves.error`. An explicit flush throws
it. Retry a lost reply with `flush()`. A taken name stays visible in
`saves.error` while the timer saves later edits. A successful explicit flush or
checkpoint clears the error. On `stale_write`, the handle keeps the original
expectations. Inspect `saves.pending`, read the newer content and apply the
resolved edits in a fresh editor with a separate store. The client never retries
stale edits against a newer sequence on its own.

To manage batching yourself, send `write` with `retry`, `expect: { seq }` and
`batch: { client, seq }`. The first sequence is the workspace position. The
second counts batches from 1 without gaps per workspace, signing key and client
label. The service writes file contents first, then atomically creates one
journal entry with the batch and retry id. Only then does it return `batch`, the
committed `seq` and `entry`. Send an identical retry with the same id to get the
original result, even after later writes. Reusing the id for a changed request
gives `retry_reused`. A gap or a different retry id at an already used number
gives HTTP 409 `batch_sequence` with `expected` and `received`. A refusal
consumes no batch number. Use a service that supports batches before enabling
autosave. Ordinary writes and patches keep their existing behavior.

## Compact autosaves

Standalone hosts opt in with `Workspaces.managed`. Route the entire request
through `run`, including authorization. Schedule `compact` on the host. A client
credential cannot trigger repository maintenance.

```ts
const host = Workspaces.managed({
  authority,
  backend,
  custody,
  served: servedBy(migrator),
  whileServed: whileServedBy(migrator),
});
const fetch = (request: Request) =>
  host.run((workspaces) =>
    createWorkspaceHandler({ authority, workspaces })(request)
  );

const report = await host.compact({
  tenant: 'acme',
  repo: 'web',
  keepAutosaves: 8,
});
await host.exclusive(() => copyBackend(backend, emptyBackup));
```

| Class               | What survives a pass                                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Autosaves           | The live or suspended tree and the last `keepAutosaves` batch revisions per live workspace. Zero keeps just the current tree and other roots. Discard drops the window. |
| Checkpoints         | Every named checkpoint, even after discard. Use signed checkpoint delivery to restore its files.                                                                        |
| Integration history | All stored revisions, including imports and every landed view version, proposals, conflict inputs and resolutions, and structured edit steps needed for undo.           |
| Execution artifacts | Workers release scratch files with the worker. Artifact bytes live with the runner under its retention policy. The core retains check results and artifact digests.     |
| Audit evidence      | The complete journal, retry and batch records, signed decisions, grants, revocations and custody audit. Expired evidence loses authority but stays recorded.            |

Only superseded batch payloads, disposable drafts and unreferenced uploads
qualify for collection. Explicit writes and patches keep their history until
discard. Rebuilding symbol identities reads previous analyzer inputs. When an
analyzer is configured, the collector keeps `.gitattributes` and paths supported
by that analyzer through the live tip or the last checkpoint after discard. Use
the same analyzer support on every host and during maintenance. The window
bounds disposable payloads between passes. It cannot cap journal, audit, graph
replay or named history growth. Raising it cannot recover bytes that expired.

The pass checks the cutover, signed histories, stored revisions and workspace
logs before deleting unreferenced seals and their file facts. It scans one
repository and holds its object names in memory. The report counts workspaces,
checkpoints, retained and removed seals, and encoded bytes deleted including
facts. Retry after interruption with the same call. It traces again so a save
can reuse a previous candidate. A repeat with nothing to collect removes zero
bytes.

Normal requests can run together. Compaction and `exclusive` wait for earlier
requests to finish and hold later requests until they finish. Include backups,
imports and restores in this ordering. Restore to a fresh backend and reopen the
service on it to avoid stale caches. Never replace a running store in place. Do
not retain the service outside a `run` callback or nest a gate call.

MemoryBackend and FileBackend share a gate per store in one process. Use one
process per file store. For multiple processes, pass a `WorkspaceGate` whose
shared and exclusive holds cover all users of the store across nodes, including
maintenance and backup jobs. Shared backends require this explicitly. Stop
unmanaged writers before enabling collection.

## Suspend, resume and discard

On the standalone service, closing an editor suspends its workspace. Use the
owner key with full repository read and edit access. The optional environment
definition is a file in the workspace. Its bytes stay sealed like any other
file. Keep secrets out of it.

```ts
const paused = await saves.close({ environment: 'dev/setup.json' });
const active = await client.resume(ws.id, paused);
const editor = await client.autosave(ws.id, { store });
```

`close()` stops accepting edits and drains this handle's in-flight saves and
local drafts. The service appends one journal entry with the saved position,
base, file revision and definition's path and content id. A later close uses the
same path with its latest bytes. Pass `environment: null` to clear it. The
suspend point takes no checkpoint name. While suspended, files remain readable
and edits and base changes are refused.

If you have no pending edits, call `client.suspend(id, { seq, entry })` with the
position you observed. The service cannot drain another editor's private store.
If a competing save wins, the lifecycle call fails with `stale_write`. Reconcile
the edits before trying again. After a lost reply repeat the same call at the
same position. After a restart, `client.get(id)` reports `lifecycle`, `seq` and
`head`. Use `head` as `entry`.

Resuming for file access allocates no compute. To run development processes, use
`await client.resume(ws.id, active, { worker: true })` or request a worker on
the first resume. This also requires full `execute` access. Retries reuse a live
worker at that position. If the process died, the service restores files to a
fresh worker and starts the setup again. After further edits suspend again to
select a new revision. Process memory is never snapshotted.

For a disposable workspace, use `await editor.discard()` instead of closing. It
waits for outstanding requests and drops unsent local drafts only after the
service acknowledges disposal. Without an editor, call
`client.discard(id, { seq, entry })`. Discard requires the owner's full edit
access. It removes the workspace from live listings and refuses further edits,
live reads and resumes. Keep the id to list named checkpoints, deliver their
files and inspect proposals. The journal retains the actor, time and history.
Discard does not collect shared objects.

A standalone host can pass `workers: new WorkspaceWorkers(allocate)` to
`Workspaces`. Route lifecycle requests for a workspace to one supervisor. The
host supplies an empty isolated filesystem and implements `write`, `start`,
`alive` and retryable `release`. It must confine repository paths, isolate
processes from service credentials, and reap workers and their files on
supervisor loss or by `expiresAt`. The service verifies each file through key
custody before calling `write`. Only after restoring the tree and checking
access again does it pass the pinned definition to `start`. A failed startup or
release can be retried at the same position.

## Update the base between edits or tests

The workspace stays on its current base until its owner signs `update-base`.
Landing, saving, naming a checkpoint, reconnecting and time spent idle never
give consent. The owner needs `edit` over the whole repository. An external
agent or local tool can use the SDK or send the signed request to
`POST /<tenant>/<repo>/workspaces/<id>/update-base`.

Stop editors and tests that use the workspace, including those of other members.
Flush pending saves. Hold off on new work until you know the outcome. The
service cannot see an editor's unsent bytes or a local test process.

```ts
const { seq } = await client.get(ws.id);
const signal = { expect: { seq }, retry: crypto.randomUUID() };
const update = await client.updateBase(ws.id, signal);
```

Keep the signal until you receive the answer. If the connection drops, resend
the same signal. A committed request returns its original result even after
another landing. A concurrent edit that wins the journal position causes
`stale_write`. Check the workspace again and wait for a fresh boundary.

Each accepted signal takes one journal position. The result gives `seq`,
`entry`, `retried` and the decision that `get` retains as `baseUpdate`, with the
previous base in `from` and the observed shared head in `to`.

- `advanced` adopts the new base. Dirty edits and deletions remain. Paths that
  now match the shared version become clean.
- `current` means the workspace already used that version.
- `paused` leaves every file and the base unchanged. The shared view has moved,
  so proposals on this base cannot land.

The client also signs for `read`. With whole-repository access the service
merges independent UTF-8 line edits against the shared ancestor. Overlapping
edits, competing additions, delete versus edit, competing moves and file versus
directory collisions need a decision. The service recognizes moves by unchanged
content. Binary and over-budget three-way diffs stay unresolved. Without read
access a clean update can still advance, but the service cannot merge text or
inspect code.

When a language analyzer is configured, competing declarations and edits on
opposite ends of a resolved import can also pause the update. The service checks
the base and both sides. If the project exceeds the analyzer's limits, the
service uses file changes alone. A clean merge still needs the project's tests
and review.

Reopen autosave handles with their existing stores to pick up the new sequence.
Existing checkpoints keep their ids, journal positions, revisions and bases.

### Upgrading a shared workspace backend

Upgrade every serving process before creating new workspaces. New workspaces use
version 2 metadata. Older services refuse that metadata. Each writer records the
existing journal parent before publishing its successor. This lets the service
detect a gap using workspace-local reads. Checking the stored chain still takes
work proportional to the workspace's history. Version 1 workspaces remain
readable and writable. Their checks also scan for later entries because older
writers can append without recording a parent. On FileBackend that scan can
visit the whole store.

For `get` with `after` and mutations with `expect.entry`, the SDK sends
`["journal-v1", input]` as the signed body on the existing route. Older services
require an object and return `malformed` before processing the request. Keep the
saved position and retry on an upgraded service. Removing the guard would let a
different history at the same sequence accept the request.

Before a rolling upgrade, set `integrationWrites: false` on new `Workspaces`
instances. This blocks resolutions and updates of dirty workspaces to another
head with `wrong_state`. Reads and retries of committed updates still work. Once
all readers support version 2 journal entries, enable integration writes (the
default). Only entries with integration results use version 2. After the first
such write, recovery requires a version 2 reader. Disabling writes does not
convert existing entries back to version 1.

## Inspect and resolve a pause

The workspace owner needs whole-repository read access to inspect the latest
update. Add a path to read all three versions. For an earlier decision, pass
`--seq N` or `{ seq: N }` to the client.

```sh
thaddeus conflicts "$workspace" --credential agent.json
thaddeus conflicts "$workspace" src/config.ts --credential agent.json --json
```

`client.conflicts` returns `null` if there is no integration record. Otherwise,
`from.revision`, `ours` and `to.revision` name the base, workspace and incoming
trees. Each file has an id derived from those revisions and its path. A null
content id means absence. For a selected path, `contents` holds the bytes, up to
the read budget. The CLI encodes them as `base64` in JSON. If the three files
together exceed 8 MiB, use `--side base`, `--side ours` or `--side theirs` with
the same path and sequence. The API takes `{ path, seq, side: 'ours' }`. Only
the selected key appears in `contents`.

Supply one write or deletion for every file whose `result` is null. A clean
merge already has a result. The service applies it with the other decisions in
one journal entry. For example, to keep the workspace copy of the only conflict
at `src/config.ts`, including a deletion, use the following call.

```ts
const path = 'src/config.ts';
const pause = await client.conflicts(ws.id, { path });
if (pause?.state === 'paused' && pause.contents?.ours !== undefined) {
  const bytes = pause.contents.ours;
  const decision = {
    expect: { seq: pause.seq },
    retry: crypto.randomUUID(),
    resolve: {
      entry: pause.entry,
      edits: [
        bytes === null
          ? { kind: 'delete' as const, path }
          : { kind: 'write' as const, path, bytes },
      ],
    },
  };
  await client.updateBase(ws.id, decision);
}
```

Keep the decision for retries. If a save or another landing wins, signal a fresh
boundary and inspect it again. Create a new checkpoint after resolution. The
journal retains the original authors. The new record names the resolving actor,
the paused entry in `resolves`, and the outcome for each file.

## Checkpoints, proposals and landings

A change ends on the service, with nothing to push:

```ts
const checkpoint = await client.checkpoint(ws.id, 'raise timeout', {
  expect: { seq: written.seq },
});
await client.propose(ws.id, 'raise timeout');
const landed = await client.land(ws.id, 'raise timeout'); // needs integrate
// landed.version is the view's new version; a workspace opened now starts there.
```

A checkpoint names the workspace's exact content, its revision, and stores only
the changed paths. A name is used once in a workspace. `propose` fixes the
candidate a landing puts on the view the workspace's base came from, and is
refused as `stale_base` when that view has moved past the checkpoint's base.
After a base update, create a new checkpoint to propose. `land` writes the new
version's revision record and lands through `Authority.land`, with the
proposal's id as the landing attempt, so `land` sent again after a lost answer
answers the version it wrote and never lands twice. The caller must reach the
workspace and hold `integrate` over every path it changes; approvals and checks
a landing rule asks for go in `evidence`.

## Review a proposal

Poll `client.queue(workspace, { after, limit, known })` with the key that will
land the change. The MCP `queue` tool, the signed HTTP route and a host calling
`callWorkspace` use the same request and response. Use `list` to discover
workspaces. The key must own the workspace or hold a read share. The principal
who delegated the owner's session can also poll a known workspace ID. Every poll
checks read access to every changed path. A page inspects up to eight proposals.
Follow `next` as `after` even on an empty page until `next` is null.

Save each page's `version` with its items. To refresh, repeat each page with its
version as `known`. An unchanged page returns `items: null`. A changed page
replaces the saved page. Poll earlier pages too, since an older proposal can
land. Restart with no saved versions when changing credentials.

Each item identifies the checkpoint and proposal, including its base and exact
revision. The proposal ID is the integration attempt ID. `attemptedAt` records
the first try, including a try interrupted before the authority answered.

- `pending` lists the required checks, their latest runs and outcomes, and
  approval counts. Your own approvals do not count toward your landing.
- `escalated` names a standing veto, a path requiring human review or an
  exhausted attempt budget. Reading the queue never spends an attempt.
- `ready` means the listed evidence satisfies the current gates for this caller.
  Pass `state.evidence` to `land`. The service checks the caller's integration
  authority and the gates again.
- `conflict` identifies the head that moved past the base. Update the base,
  resolve any file conflicts and propose a new checkpoint.
- `landed` gives the signed head's ID, version and evidence. It stays landed
  when a later change moves the view again.

When a view uses
[semantic review](../authority/README.md#require-review-by-change-risk),
`state.review` gives the strongest classification, policy and analyzer versions,
the decisive path when available, and the required reviewers. Its `requirement`
is `auto`, `approval` or `human`. Use `state.kind` for the overall decision.

The service compares the proposed checkpoint with its landing base. It uses the
proposer's read proof to open changed files, their local dependencies and the
root `.gitattributes`. Formatting and comments can clear automatically. So can
updates to existing files marked `linguist-generated` on the base, unless they
change sensitive logic. A header in the file cannot grant this exemption.

The proposal ID binds the finding to the checkpoint. Missing read access,
analysis limits, parse errors and unresolved references in the changed files
require a listed human. A policy change also requires human review if the new
policy uses semantic review. A new checkpoint gets a fresh assessment. Landed
proposals retain the decision under the policy that accepted them.

If the queue reports `authorship`, the checkpoint predates author tracking on
this view. Create and propose a fresh checkpoint in each original workspace.
Until the service knows who wrote the change, no approval can count.

On the standalone service a worker with `execute` over the changed paths can
report a required check. Keep the proposal and policy from the job you ran.

```ts
await worker.recordCheck(workspace, {
  checkpoint: item.checkpoint.seq,
  proposal: item.proposal.id,
  policyVersion: state.policyVersion,
  name: check.name,
  run: check.run + 1,
  outcome: exitCode === 0 ? 'pass' : 'fail',
});
```

Save the request before sending. After a lost reply resend the same run with the
same key. A different result for that run returns `retry_reused`. A run number
gap or a different proposal or policy returns `stale_result`. A revoked result
no longer counts. Run the check again with the next number. A policy change
starts a fresh set of checks and reviews. A new run supersedes every earlier
result for that check. Landing with an older pass returns `stale_evidence`.

Only workspace calls populate the queue. Approvals recorded before the upgrade
remain usable by ID at landing, subject to the current policy and revocations.
To include them in the queue, approve again after upgrading. The approval index
requires conditional writes, as landing does. On a store with only atomic
creation, `approve` returns signed evidence by ID and leaves the queue
unchanged.

## Coordinate integration on the standalone service

Give the integration key a short-lived session with `read`, `edit` and
`integrate` on the same repository and paths. Keep `execute` and `review` on
separate keys. Each author shares read access to the proposed paths with the
integration key. Enable `automation` on the repository's landing rule for this
view. Without that rule the coordinator asks for human review.

Pass one to eight proposals from `queue` or `propose`. A batch must share one
base head and change disjoint paths. The service uses the proposal ID and its
log position to load each checkpoint, even if the author kept editing.

```ts
const sources = [
  { workspace: firstId, proposal: first.proposal },
  { workspace: secondId, proposal: second.proposal },
];
const result = await integrator.coordinate(sources);
if (result.kind === 'pending') {
  const { workspace, checkpoint, proposal } = result.candidate;
  // Share read access with the check worker and any required reviewers.
  // Run the pending checks against proposal.revision, then record each
  // result with workspace, checkpoint, proposal.id and result.status.policyVersion.
}
```

The service can land a current proposal with passing checks directly. For new
checks, reruns, a batch or a moved head on eligible paths, it opens a separate
workspace owned by the integration key. It merges independent line edits, seals
the result and proposes a new checkpoint. With an analyzer configured, edits to
a module and its importer in separate proposals require resolution. Checks and
reviews must name the new candidate. A check worker can use
`folder pull --revision` with full read access to verify the exact tree. The
service never runs commands supplied by the proposal.

Analysis skips unrelated files outside the key's read scope. It needs the root
`.gitattributes` when present to classify generated and excluded files, and
access to the source files involved in the merge. Missing access returns
`analysis_unavailable`. Retry with the required grants on the same key.

Call `coordinate` again with the original sources after a check, review,
disconnect or restart. If another worker is building the candidate, `preparing`
means retry the same request. An active worker renews its claim every 10
seconds. If it stops renewing, another worker can take over 30 seconds after the
last renewal. A moved head requires a fresh candidate. A ready candidate lands
through the same policy, veto, evidence and head checks as `land`. A committed
batch returns one signed head in every source queue. After a lost reply,
retrying any source returns that landing. A batch that mixes landed and
outstanding work returns `conflict`.

`escalated` names the reason to stop. A failed check needs a new signed run. For
a sensitive path, complete human review and checks on the original proposal. The
coordinator only lands it while its base is current and spends no automation
slot on it. A veto ends when withdrawn, when its recording credential is revoked
or when the principal loses the required grant. Credential expiration alone
leaves it in force. The coordinator spends the rule's `maxAttempts` per head,
including unsuccessful resolutions. Each source allows four distinct resolution
jobs across head changes. Repeating the same batch on the same head with the
same key reuses its job. A call tries at most four rounds and accepts at most
200 changed paths. Resolution compares trees of at most 20,000 files each and
opens at most 8 MiB of plaintext per job, including analysis. Exhaustion returns
`attempt_limit` or `compute_limit`.

## Errors and retries

A refusal carries a stable `code`, a message and, where it helps, `details`.
Over HTTP it is `{ error, message, details }` with the status `statusOf` gives
the code. The authority's codes pass through, so `expired` means open a new
session and `revoked` means the session was closed.

`create`, `write`, `patch` and `checkpoint` carry a retry id. Sent again with
the same id after a lost answer, a request answers from what it committed and
commits nothing twice. The client makes an id for a call that is given none and
does not hand it back, so such a call cannot be sent again: a second `create`
without the id opens a second workspace. For every request you may have to
repeat, make the id yourself, keep it and pass it as `retry`:

```ts
const retry = crypto.randomUUID();
const send = () => client.write(ws.id, edits, { retry });
const result = await send().catch(() => send());
```

On `conflict`, send the same request again with the same id.

`share` takes no retry id. It names the membership version it replaces, and the
same change sent again answers what it answered the first time while that change
is the newest. Once another change followed, it is refused as `stale_members`
with the version the membership is at; read `members` and decide again.

## Hosting

```ts
import {
  createWorkspaceHandler,
  servedBy,
  Workspaces,
} from '@thaddeus.run/workspace';

const workspaces = new Workspaces({
  authority,
  custody,
  backend,
  served: servedBy(migrator),
  contentCache: objects, // optional, an ObjectCache from @thaddeus.run/cache
});
const handler = createWorkspaceHandler({
  authority,
  workspaces,
  prefix: '/api',
});
Bun.serve({ fetch: handler });
```

A workspace opens on a cut-over repository that `@thaddeus.run/migrate` moved
in. Its records live under that repository's `trusted/` prefix, so a rollback of
the repository removes them. A call that races the rollback can leave a record
behind; it belongs to the cutover that ended, and nothing reaches it. Several
service processes may serve one backend whose conditional writes are `shared`:
each reads a workspace's membership and journal forward before it decides.

`Workspaces.overview` lists every workspace of a repository with where it stands
and no path or content. It is for a host that has itself decided the caller may
see them all, and the HTTP handler never calls it.

`Workspaces.graph` answers a workspace's symbol graph (THA-36): definitions,
references, calls and imports with stable symbol ids, bound to the journal
entry, content revision and analyzer version it describes, with its coverage and
how far it is behind the head. Pass an `analyzer`, such as `TypeScriptAnalyzer`
from `@thaddeus.run/graph/typescript`, or a function that loads one; without it
`graph` answers `unavailable`. The service brings one model per workspace
forward from the journal, at most `graphEntries` entries a call, and rebuilds it
after a restart with the same ids. Only a caller who may read every file gets
the full graph. The `edit-targets` call selects one file from this graph.

A host with its own transport calls `callWorkspace`. Every call carries the
`digest` its caller signed, which the transport works out again from what it
received, as `requestDigest` does for an HTTP request. It must cover the call,
the workspace and the whole input. A call with no digest is refused, because its
proof would pass for another workspace or other content at the same paths. For
`patch`, `propose`, `suspend`, `resume` and `update-base` with a read proof,
pass `readDigest` as well. It binds the read proof inside the input to the same
request with an empty body.

A host that limits storage passes `storing`, which runs when a `create`,
`write`, `patch`, `share`, `update-base`, `checkpoint`, `propose`, `approve`,
`suspend`, `resume`, `discard`, `record-check` or `land` is about to store
something new. A write retried with the same id gets its original answer without
another storage check.

`@thaddeus.run/mcp` serves a subset of the calls as MCP tools, and
[the agent guide](../../docs/agent-guide.md) says how an agent uses them. The
[design](../../docs/superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
has the full contract and its limits, and the
[verification](../../docs/tha-152-verification.md) what was observed.

## Query a repository without a checkout

Use a workspace you own or one shared with your key for `read`. Its base pins a
repository view and version. Queries include the workspace's saved changes. A
read-only agent needs only the workspace id and its session.

```ts
const found = await client.indexed(ws.id, { kind: 'symbols', name: 'run' });
if (found.answer.kind === 'symbols') {
  const symbol = found.answer.rows[0]?.id;
  if (symbol) {
    const query = { kind: 'callers', symbol } as const;
    const { version } = found;
    const first = await client.indexed(ws.id, query, { version, limit: 20 });
    if (first.next) {
      const second = await client.indexed(ws.id, query, {
        version,
        after: first.next,
      });
    }
  }
}
```

The public HTTP handler accepts signed POST requests to
`/<tenant>/<repo>/workspaces/<id>/queries/<kind>`. The body holds the filters,
covered grant, and page options. The proof covers the route and body. A host
with its own transport can call `Workspaces.queryPage` with a read
authorization.

| Kind                    | Result                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history`               | One row per visible path, oldest first. Filter by exact `path`, `author`, or inclusive `from` and `to` times in milliseconds.                                              |
| `ancestor`              | Whether `ancestor` precedes or equals `descendant` on this chain. Use ids from history. Omit the descendant for the workspace tip. Hidden and unknown ids both give false. |
| `changed-paths`         | Visible paths with different content ids, in path order. A missing side has a null id.                                                                                     |
| `diff`                  | A Git patch for one exact `path`. Binary files have null text. Hidden, missing and unchanged paths return no rows. The two inputs together can hold up to 4 MiB.           |
| `semantic-diff`         | File patches, declared steps, symbol changes and direct impact between checkpoints. Requires full workspace read access.                                                   |
| `symbols`               | Declarations filtered by optional exact `name` and `path`.                                                                                                                 |
| `callers`, `references` | Sites for a stable `symbol` id. Supply the `version` that returned it.                                                                                                     |

`changed-paths` and `diff` compare the pinned base to the workspace. To start
earlier, pass a visible service head id from history as `fromHead`. The service
checks that head on the chain leading to the base. You can also name an empty
pinned base by id. A journal entry cannot stand in for a signed head.

Each page carries an opaque `version`. It binds the workspace, base, journal
position, readable revision, caller, access and analyzer. Use a metadata version
for history, ancestry, changed paths and diffs. The three semantic queries share
an analyzer-bound version. Their `coverage` describes the readable files. Symbol
grants expose only permitted declarations and sites, with null coverage and
caller ids. They cannot read history, changed paths or patches.

For `semantic-diff`, use checkpoint names or numbers in journal order. Omit
`from` to compare with the workspace's opening revision. Later saves and base
updates do not change the comparison. Use its own version for every page.

```ts
const review = await client.indexed(ws.id, {
  kind: 'semantic-diff',
  from: 'before',
  to: 'candidate',
});
```

Each page binds both checkpoint ids, journal positions and revisions to the
workspace base, analyzer, limits, classifier and current policy version.
`beforeCoverage` describes the starting point and `coverage` the end. File rows
keep both content ids. If the inputs exceed 4 MiB or the encoded row exceeds 8
MiB, `patch` is null and paging continues. Intent rows show transaction steps in
order, including steps later undone. Symbol rows follow stable ids. A hand
rename ends one id and starts another.

Call and reference rows explain why each direct site appears. `changed-symbol`
means its target changed. `changed-edge` includes calls redirected by a
re-export. For sites inside an edit that the service cannot pair confidently,
`edited-range` shows both sides without claiming that the target changed.

`verified` describes the structural comparison under that analyzer. `heuristic`
covers comment-only and formatting classifications, gaps in resolution and
uncertain impact. `unavailable` means analysis was missing or a file could not
be analyzed. Held symbols appear as `unverified`. No result proves the complete
impact or reduces a review requirement. A path or symbol grant cannot read this
full comparison. Use `diff` for a file within a path grant.

A history row's `verification` says what the service checked. It verifies the
service signature on a head (`service-signature`) and the content hash and links
of journal entries (`journal-hash`). The `author` is the requesting key as
recorded by the service. Neither check proves the author signed the record or
that the service supplied every match. Every page says
`completeness: 'unproven'`.

Pages hold up to 200 rows and 8 MiB of row data. Pass `next` back as `after`
with the same query, credential and version. Only visible matches count toward
the cursor. A null cursor ends this projection. Each call checks access again.

- On HTTP 409 `stale_result` with `details.reason` equal to `behind`, repeat the
  call. The service advances the index in bounded steps. A comparison inspects
  up to 20,000 candidate paths per call by default. The server keeps progress
  for the four most recent comparison bases per projection. Cache eviction or a
  restart can require more retries.
- On `changed`, discard the cursor and read a fresh version. Repeat the symbol
  lookup before asking about its sites. Access loss can instead refuse a read.
- Pass an `AbortSignal` as `signal` to cancel. The SDK rejects with the abort
  reason. The service can finish an in-progress read or analysis step before it
  observes cancellation. No cursor advances on the server.
- After cancellation, a lost reply or a restart, call the SDK again with the
  same inputs and a fresh signal. It signs a new request. An unpinned first page
  can see later saves. The SDK never retries or switches versions itself.

## Indexed queries and subscriptions

A trusted host can ask `Workspaces.indexed` about the current workspace with a
`read` authorization. For example, look up a declaration, then ask for its
callers at the same version.

```ts
const found = await workspaces.indexed(read, ws.id, {
  kind: 'symbols',
  path: 'src/api.ts',
  name: 'run',
});
if (found.answer.kind === 'symbols') {
  const symbol = found.answer.rows[0]?.id;
  if (symbol) {
    const query = { kind: 'callers', symbol } as const;
    const callers = await workspaces.indexed(
      read,
      ws.id,
      query,
      found.version.id
    );
    const updates = workspaces.subscribe(read, ws.id, query, found.version.id);
    const first = await updates.poll();
  }
}
```

- `files` takes an optional path `prefix`. It reads the pinned base with journal
  edits applied, in path order.
- `history` returns one row per visible path in a service head or journal entry.
  Filter by exact `path`, `author`, or inclusive `from` and `to` times in
  milliseconds. Ties follow record order. The author is the key the service
  recorded as requesting the head advance or making the edit.
- `ancestor` tests whether a visible head or entry id precedes or equals
  `descendant`. A base advance inherits both the previous journal entry and the
  new shared head. Shared heads never inherit private workspace entries. Omit
  `descendant` for the current position.
- `symbols` filters declarations by optional exact `name` and `path`.
  `references` and `callers` take a stable `symbol` id and return individual
  sites. Check `coverage` for files and uses the analyzer could not resolve.
  Without a usable analyzer these calls raise `index_unavailable`.

Each answer has at most 200 rows and sets `truncated` if more matched. The
version binds the workspace, base head, journal position, readable tree
revision, access and analyzer. With full access the revision matches a
checkpoint at that position. For path grants, the service filters paths before
analysis. For symbol grants, it resolves on the full tree and filters rows
before pagination. Symbol grants return zero work counts and null coverage
because the full model includes private files. Metadata queries have null
analyzer and coverage, so use their version ids with other metadata queries.

Each poll rechecks access. For `references` and `callers`, pass the version id
from the symbol lookup as the fourth argument to `subscribe`. The first poll
requires that version. Each subscription handles polls in order. Later polls
return a null answer until the rows, truncation, access or analyzer change.
Polls always return the current version, coverage and work counts. Intermediate
edits can coalesce. Drop the subscription to stop polling and create a new one
after reconnecting. Losing access can refuse a poll even when no file changed.

On `stale_result`, check `details.reason`. For `behind`, repeat the call. Each
call can advance the workspace fold and the selected index by up to
`graphEntries` records each. A subscription holds its unfinished replay across
cache evictions until it catches up or the host drops it. The service rebuilds
indexes from the pinned view and journal after a restart.

For `changed`, read a fresh version before asking dependent questions again. If
the paths a subscriber can read change, a `references` or `callers` poll returns
this error. Look up the symbol again and start a new subscription. A merged
declaration can have a different id when only part of it is visible.

Run `bun packages/workspace/test/fixtures/measure-indexed.ts` after
`moon run workspace:build` for cold, warm and post-edit timings on a local file
backend. The timer includes permission checks and excludes writes. `work` counts
index replay, parsing, resolution and file index updates. Computing the revision
after a change still visits visible file metadata.

## Investigate a regression and stage a revert

Use a workspace you own on the standalone trusted service. Both calls require
read and edit access to the whole repository. An investigation uses signed heads
through the workspace's pinned base and named checkpoints in that workspace. A
checkpoint after a base advance can have two parents. Use the point ID, since
two different points can hold the same revision.

```ts
const { id } = await client.create();
const run = 'flags-17';
let report = await client.bisect(id, { run, from: 12 });
while (report.next !== null) {
  const point = report.next;
  let page = await client.bisect(id, { run, from: 12, snapshot: point });
  // Write each piece at its byte offset in a fresh directory on a trusted worker.
  const dir = await freshDirectory();
  while (page.files) {
    for (const file of page.files) await writePiece(dir, file);
    if (!page.nextFile) break;
    page = await client.bisect(id, { run, from: 12, snapshot: page.nextFile });
  }
  const { outcome, result } = await testFlags(dir);
  report = await client.bisect(id, {
    run,
    from: 12,
    trial: { point, command: 'test-flags', outcome, result },
  });
}
```

The service opens files through audited key custody. It never runs the command.
It seals the command, result, actor, and time together. One run keeps one
observation per point. Send the same observation after a lost reply. Use a new
run name for a different test. Outcomes are `good`, `bad`, and `skip`. `next`
bisects untested intervals until every point has an observation. `introductions`
lists failures whose direct parents all passed the same command. A skipped or
missing parent leaves the cause open. A passing point never rules out a failure
elsewhere.

The compiled CLI runs one test in a fresh temporary directory. Only run code you
trust. Exit 0 passes, 125 skips, and 1 through 124 fail. Omit the command to
read the report. Keep secrets out of the command and its output.

```sh
thaddeus bisect "$ws" --credential agent.json --run flags-17 --from 12 --json -- sh test-flags
thaddeus revert "$ws" 14 "$head" --credential agent.json --retry undo-14
```

To undo an accepted version, use its signed head ID and version. Start from the
latest base. Both the accepted tree and the workspace must still hold what that
version left at each changed path. A conflict refuses the whole edit. The
inverse records who requested it and the original head in a new journal entry.
Checkpoint and propose it as usual.

```ts
const saved = await client.revert(id, { version: 14, head, retry: 'undo-14' });
const cp = await client.checkpoint(id, 'inverse', {
  expect: { seq: saved.seq, entry: saved.entry },
});
await client.propose(id, cp.name);
await client.land(id, cp.name, { evidence, actorClaims });
```

Use a clean workspace for the inverse alone. A checkpoint includes every
outstanding edit. Landing still enforces the current approval, check, and veto
rules. Trial results confer no authority. Optional `actorClaims` come from
`signActorClaim` in `@thaddeus.run/authority` over the proposed head content.

A report covers up to 100 points. Choose the first version with `from` or open a
workspace at an earlier version. Revert reads at most 100 signed heads,
including the parent. Each snapshot page holds up to 200 files and 8 MiB. A
revert changes up to 200 paths. Commands and results hold up to 1,024 and 4,096
characters respectively.
