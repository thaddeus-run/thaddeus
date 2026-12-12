# @thaddeus.run/workspace

Remote workspaces for a trusted Thaddeus service. An agent opens a workspace on
one version of a repository, reads and edits files through signed calls, and
never holds a checkout.

A workspace points at an immutable base revision and stores only the paths it
changed. Everything else is read from the base's own sealed files, which every
workspace on that base shares. Opening a workspace reads one head record and
writes three small records, whatever the repository holds.

- `Workspaces` is the service. Each change is a transaction that commits as one
  journal entry, created with an atomic create, and is acknowledged once that
  entry exists. An edit can name the content it expects a path to hold and is
  refused as `stale_write` when the workspace holds something else.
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

| Call          | Scope             | What it does                                           |
| ------------- | ----------------- | ------------------------------------------------------ |
| `session`     | the one it names  | Says what the credential may do right now              |
| `create`      | `edit`            | Opens a workspace on a view's version                  |
| `list`        | `read`            | The workspaces the caller's key owns or is a member of |
| `get`         | `read`            | Base, sequence, changed-path count and access          |
| `files`       | `read`            | The files in path order, a page at a time              |
| `changes`     | `read`            | The paths that differ from the base                    |
| `read`        | `read`            | Files, whole or in slices, at most 8 MiB a call        |
| `write`       | `edit`            | File edits with exact bytes, as one transaction        |
| `patch`       | `edit` and `read` | Text edits the service applies, as one transaction     |
| `query`       | `read`            | Lines that hold a text, a page at a time               |
| `members`     | `read`            | Who the workspace is shared with                       |
| `share`       | `edit`            | Replaces who it is shared with, for its owner          |
| `checkpoint`  | `edit`            | Names what the workspace holds now                     |
| `checkpoints` | `read`            | The checkpoints in order, with their proposals         |
| `propose`     | `edit`            | Offers a checkpoint for landing on its base's view     |
| `land`        | `integrate`       | Makes a proposed checkpoint the view's next version    |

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
the rest of that file. A page can be empty and still name a next one.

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
refused as `stale_base` when that view has moved past the base: open a workspace
on the newest version and make the change there. `land` writes the new version's
revision record and lands through `Authority.land`, with the proposal's id as
the landing attempt, so `land` sent again after a lost answer answers the
version it wrote and never lands twice. The caller must reach the workspace and
hold `integrate` over every path it changes; approvals and checks a landing rule
asks for go in `evidence`.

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

A host with its own transport calls `callWorkspace`. Every call carries the
`digest` its caller signed, which the transport works out again from what it
received, as `requestDigest` does for an HTTP request. It must cover the call,
the workspace and the whole input. A call with no digest is refused, because its
proof would pass for another workspace or other content at the same paths. A
`patch` carries a second proof, for `read`, inside its input, so it needs a
second digest, `readDigest`: the digest of the same request with an empty body,
as the client signs it. A patch without one is refused too.

A host that limits storage passes `storing`, which runs when a `create`,
`write`, `patch`, `share`, `checkpoint`, `propose` or `land` is about to store
something new. A request sent again is answered from what it committed without
that check, so a write that committed just under the limit still gets its
answer.

Not built here: autosave batches (THA-153), moving a workspace to a newer base
(THA-11) and discarding one (THA-156). `@thaddeus.run/mcp` serves these calls as
MCP tools, and [the agent guide](../../docs/agent-guide.md) says how an agent
uses them. The
[design](../../docs/superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
has the full contract and its limits, and the
[verification](../../docs/tha-152-verification.md) what was observed.
