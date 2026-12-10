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
import { Identity } from '@thaddeus.run/identity';
import { openSession, WorkspaceClient } from '@thaddeus.run/workspace';

// A member opens a session for an agent key it runs.
const agent = Identity.create();
const url = 'https://service.example/acme';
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
const ws = await client.create({ name: 'fix-login' });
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

| Call      | Scope             | What it does                                           |
| --------- | ----------------- | ------------------------------------------------------ |
| `session` | the one it names  | Says what the credential may do right now              |
| `create`  | `edit`            | Opens a workspace on a view's version                  |
| `list`    | `read`            | The workspaces the caller's key owns or is a member of |
| `get`     | `read`            | Base, sequence, changed-path count and access          |
| `files`   | `read`            | The files in path order, a page at a time              |
| `changes` | `read`            | The paths that differ from the base                    |
| `read`    | `read`            | Files, whole or in slices, at most 8 MiB a call        |
| `write`   | `edit`            | File edits with exact bytes, as one transaction        |
| `patch`   | `edit` and `read` | Text edits the service applies, as one transaction     |
| `query`   | `read`            | Lines that hold a text, a page at a time               |
| `members` | `read`            | Who the workspace is shared with                       |
| `share`   | `edit`            | Replaces who it is shared with, for its owner          |

`openSession` and `closeSession` issue and revoke the credential a session is.
Every call has a bound, listed in `src/limits.ts`. A call over one is refused as
`too_large` or answers a page with a cursor.

## Version checks and sharing

The key that creates a workspace owns it, and no other key reaches it until the
owner shares it. `share` gives each member `read`, `edit` or both over the path
patterns the owner names. A member is also bound by its own credential, so it
reaches the paths both allow. A workspace the caller cannot reach answers
`not_found`, the same as one that does not exist.

An edit says what it expects with `expect`: a content id, or `null` for no file.
A write can name the sequence it was made at with `expect: { seq }`. A shared
workspace refuses a write that names neither, so the last writer never silently
wins. The second of two writers to one path gets `stale_write` with what the
path holds now:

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

## Errors and retries

A refusal carries a stable `code`, a message and, where it helps, `details`.
Over HTTP it is `{ error, message, details }` with the status `statusOf` gives
the code. The authority's codes pass through, so `expired` means open a new
session and `revoked` means the session was closed.

Calls that change something carry a retry id, which the client makes unless it
is given one. Sent again with the same id after a lost answer, a request answers
from the entry it committed and commits nothing twice. On `conflict`, send the
same request again.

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
the repository removes them. Several service processes may serve one backend
whose conditional writes are `shared`: each reads a workspace's membership and
journal forward before it decides.

`Workspaces.overview` lists every workspace of a repository with where it stands
and no path or content. It is for a host that has itself decided the caller may
see them all, and the HTTP handler never calls it.

Not built here: checkpoints and autosave (THA-153), moving a workspace to a
newer base (THA-11), discarding one (THA-156), and the CLI and MCP packaging
(THA-169). The
[design](../../docs/superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
has the full contract and its limits, and the
[verification](../../docs/tha-152-verification.md) what was observed.
