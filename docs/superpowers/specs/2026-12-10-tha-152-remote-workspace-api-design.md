# THA-152 remote workspace API for external agents

**Date:** 2026-12-10 **Status:** Implemented in `@thaddeus.run/workspace`,
served by ThadHub **Issue:**
[THA-152](https://linear.app/thaddeus-run/issue/THA-152) (GitHub
[#221](https://github.com/thaddeus-run/thaddeus/issues/221)) **Verification:**
[`docs/tha-152-verification.md`](../../tha-152-verification.md)

## Intent

An agent that wants to change a repository today needs a checkout: a clone, the
keys to decrypt it and a push at the end. The trusted service could authorize
agents (THA-150), land their work (THA-67) and serve a migrated repository's
files to a browser, but it had no way to let an agent edit.

THA-152 adds that. An agent opens a workspace on the service, reads and edits
files through signed calls, and never holds a checkout. Opening a workspace
copies nothing, and an edit costs what the edit is worth, whatever the
repository holds.

| Criterion                                                                                                           | Where                                    |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| A workspace from an immutable base and a changed-path overlay, sharing unchanged objects                            | Sections 1 and 2                         |
| Bounded read, list, write, patch, query and session calls with version checks and machine-readable errors           | Sections 3, 4 and 6 to 9                 |
| Explicitly shared workspaces with scoped membership and stale-write rejection                                       | Sections 4 and 5                         |
| Two external agents on separate machines, real workspace state in ThadHub, and measured create, read and edit costs | Sections 11 and 12, and the verification |

## Scope

The work is a new public package, `@thaddeus.run/workspace`, with three parts:
the service (`Workspaces`), an HTTP handler over it, and a client that signs
requests. ThadHub mounts the same calls under its trusted routes, which is the
hosted side of the last criterion.

A workspace needs a base, and the only repositories the trusted service holds
are the ones `@thaddeus.run/migrate` moved in. So a workspace opens on a version
of a view of a cut-over repository. A repository created in the trusted service
from nothing does not exist yet.

These are other issues' work, and nothing here builds them:

- Autosave batches, named checkpoints and the saved or unsaved states (THA-153).
  A write here is durable when it returns, and that is all.
- Moving a workspace to a newer base (THA-11, THA-85).
- Landing a workspace's content on a view. `Authority.land` exists (THA-67); a
  checkpoint to land comes with THA-153.
- Suspending, discarding and collecting workspaces (THA-156, THA-157).
- Symbol queries and structured edits (THA-36, THA-145, THA-148).
- `--json` on every CLI command, an MCP server and an agent guide (THA-169).
  This issue gives them the HTTP API and the client to build on.
- A workspace page in ThadHub (THA-154). ThadHub serves the state as JSON to an
  organization's admins. Nobody has designed the page yet.

## 1. A workspace

A workspace is three things: a base it never changes, the paths it changed, and
a journal that says how they got that way.

**The base** is one version of one view: the service head record at that version
and the revision it names. Opening a workspace reads that head record and writes
the workspace's own record. It does not read the revision, so it costs the same
for an empty repository and a large one.

**The overlay** is the set of paths whose content differs from the base, each
with its content id, or none when the workspace deleted the path. A path the
workspace wrote back to what the base holds leaves the overlay again. `changes`
answers the overlay and nothing else, because that is all a workspace stores of
its own.

**Reads** of a path outside the overlay go to the base revision's own sealed
file. Every workspace on that base reads the same record, and so does ThadHub's
file page.

**Content** a workspace writes is sealed under the repository's content names,
`trusted/<tenant>/<repo digest>/content/<path digest>/<content id>`, the names
the migrator uses. Two workspaces that write the same bytes to the same path
store them once. A later landing finds them already there, so it uploads
nothing.

Isolation is a matter of which state a caller can see, not of separate storage.
A sealed file opens only under a `read` authorization for its path, and the
service resolves a path to a content id only inside a workspace the caller may
reach. No call takes a content id from a client.

## 2. Records

Everything a workspace stores lives under its repository's trusted-format
prefix, `trusted/<tenant>/<repo digest>/`. ThadHub counts storage by that
prefix, so a workspace counts toward its repository. A rollback of the
repository deletes that prefix, and its workspaces go with it.

| Record              | Key under the prefix                       | Kind                            | Written by        |
| ------------------- | ------------------------------------------ | ------------------------------- | ----------------- |
| The workspace       | `workspace/<id>/meta`                      | create once                     | `create`          |
| A transaction       | `workspace/<id>/journal/<seq>`             | log                             | `write`, `patch`  |
| A membership change | `workspace/<id>/members/<version>`         | log                             | `share`           |
| Index entry         | `workspace-of/<key digest>/<id>`           | marker                          | `create`, `share` |
| A sealed file       | `content/<path digest>/<content id>`       | create once                     | `write`, `patch`  |
| Its facts           | `content-facts/<path digest>/<content id>` | overwritten with the same value | `write`, `patch`  |

A log is a run of keys numbered from 1, each created with an atomic create, as
the authority keeps policy versions and revocations (THA-68). Appending is the
compare-and-swap. A process that has read a log to `n` learns whether anything
changed with one read of `n + 1`.

The workspace id is a digest of the tenant, the repository, the cutover the
repository is served under, the creating key and the request's retry id. The
same create sent again names the same workspace, and two keys can never name
each other's.

A workspace belongs to the cutover it was opened under. A rollback deletes the
repository's trusted records, its workspaces among them, and a repository that
is moved in again is served under a new cutover. `Migrator.served` answers the
sequence of the cutover state, and that number is part of every workspace id, of
the workspace's own record and of the name a process caches its state under. So
a process that had a workspace in memory before a rollback finds nothing under
the new cutover, and a record that a write racing the rollback left behind is
not a workspace of it. Without this, a long-lived process such as a tenant
object kept answering for workspaces whose records were gone, and acknowledged
writes that no other process could read.

Each key that owns or is a member of a workspace has an index entry for it, and
one more entry lists it under the repository as a whole. `list` reads the first
kind and a host's overview reads the second. The index is written after the
record it points at and again by any retry. A listing checks every entry against
the workspace's own membership, so a stale entry shows nothing.

## 3. Transactions and the journal

Every change is a transaction, and a committed transaction is one journal entry:

```text
JournalEntry {
  workspace   workspace id
  seq         1, 2, 3, … with no gaps
  previous    id of entry seq - 1, or null
  kind        'write' | 'patch'
  changes     [{ path, before, after }]   content ids, sorted by path
  unchanged   [{ path, contentId }]       paths the request named that already
                                          held what it asked for; left out
                                          when there are none
  retry       { id, digest of the request }
  actor       { principal, subject, kind, credential }
  at          the service's clock
  id          hash of every field above
}
```

A transaction commits in this order, and the journal create is the only commit
point:

1. Read the workspace's membership and journal forward.
2. Check the caller's access to every path.
3. Look up the caller's retry id. An entry by the same key that carries it with
   the same request digest is the answer. With another digest the call is
   refused as `retry_reused`. A retry id belongs to the key that sent it, so two
   keys in a shared workspace may use the same one.
4. Check the expectations (section 4).
5. Seal content that is not stored yet.
6. Create `journal/<seq + 1>`. If another process created it first, go back to
   step 1.
7. Answer.

A transaction is all or nothing, because nothing refers to its content before
step 6. A process that dies before step 6 leaves the workspace as it was, plus
sealed files nothing points at, which THA-157 collects. A process that dies
after step 6 has committed, and the retry answers from the entry.

`changes` and `unchanged` together say what every path of the request held once
the entry committed. A retry is answered from them alone, so its answer is the
first answer whatever was written since.

A transaction that changes nothing still commits an entry with no changes.
Without it, a retry could not tell "already done" from "never happened", and a
late retry could overwrite a newer write.

The entry differs from the proposal in the
[semantic authority design](../../specs/2026-10-18-thaddeus-semantic-authority-design.md)
in two ways, both on purpose.

- It names no `result` revision. A revision id hashes every path of the
  repository, so computing one per write would make a write cost what the
  repository's size costs. `previous` chains the entries, and an entry's id with
  the base fixes the content exactly. A checkpoint (THA-153) computes the
  revision once, when something needs it.
- It records what changed, not the steps the caller sent. File edits and text
  edits both end as content ids. The `kind` says which the caller sent.
  Structured steps arrive with THA-145.

The service does not sign journal entries. A head record is signed because it is
the root of a view's history. A journal is working state, and the checkpoint
that names one of its entries is the record a landing will cite.

Per ADR 0006 an entry's `actor` is what the service recorded for the credential
that sent the request. It is never that actor's signature.

## 4. Version checks

An edit can say what it expects the path to hold:

- `expect: "<content id>"` on a write, a delete or a patched file. The path must
  hold exactly that content.
- `expect: null` on a write. The path must hold no file.
- `expect: { seq }` on the transaction. The workspace must be at that sequence.

A transaction whose expectations do not hold is refused as `stale_write` and
changes nothing. The refusal carries the workspace's sequence and, per path,
what the caller expected and what the path holds, so the caller can read the new
content and decide.

A workspace nobody shares takes writes without expectations: one key writes it,
and requiring a read before every write would only cost a round trip. A shared
workspace refuses a transaction with `expectation_required` unless every edit
names what it expects or the transaction names a sequence. This holds for the
owner too. That is how the contract's rule, that the last writer never silently
wins, is kept: two writers to one path cannot both commit without one of them
having seen the other's content.

Writers of different paths do not conflict. Each one's expectations hold
whatever the other did.

## 5. Sharing

The key that creates a workspace owns it. Until the owner shares it, no other
key reaches it: not another agent of the same member, not the member's own key,
not a tenant admin. A workspace the caller cannot reach answers `not_found`, the
same as one that does not exist.

`share` replaces the list of members. A member is a key, the scopes it gets
(`read`, `edit` or both) and the path patterns they cover, with the same pattern
syntax as a grant. What a member may do in a workspace is what the membership
allows and the member's own credential allows. A member over `**` whose
credential covers `docs/**` reaches `docs/**`.

Membership is a log of versions. A change names the version it replaces and is
refused as `stale_members` when another change got there first. It takes effect
for every call that starts after it returns, in any process. A call that had
already read the membership when the change was written finishes with what it
read, which is the boundary THA-68 states for gates. Its journal entry names the
credential, so an auditor can find it.

Only the owner changes membership. A member who tries gets `not_owner`.

`list` finds a key's workspaces through one index entry for each. A change
writes the entries of its members after it commits and deletes those of the keys
it left out. A listing checks every entry against the membership, so an entry
that outlived its member shows nothing. The other direction is the one that must
not happen: a member with no entry. So a retry of a change writes its entries
again, and a change that deleted entries reads the membership once more
afterwards and puts back the entry of anyone another process has made a member
again meanwhile.

The owner is the key, not the member behind it. An agent keeps its key for the
life of its workspace and renews its session under that key. If the key is lost,
nobody reaches the workspace, and THA-156 owns what happens to it then.

## 6. Calls and bounds

Each call needs one scope, and each has a bound it cannot pass.

| Call      | Scope             | What it does                                           | Bound                                                  |
| --------- | ----------------- | ------------------------------------------------------ | ------------------------------------------------------ |
| `session` | the one it names  | Says what the credential may do right now              |                                                        |
| `create`  | `edit`            | Opens a workspace on a view's version                  |                                                        |
| `list`    | `read`            | The workspaces the caller's key owns or is a member of | 100 a page                                             |
| `get`     | `read`            | One workspace: base, sequence, changed paths, access   |                                                        |
| `files`   | `read`            | The files in path order, with an optional prefix       | 1,000 a page, 20,000 paths looked at                   |
| `changes` | `read`            | The paths that differ from the base                    | 1,000 a page, 20,000 paths looked at                   |
| `read`    | `read`            | Files, whole or in slices                              | 200 files, 8 MiB answered                              |
| `write`   | `edit`            | File edits with exact bytes, as one transaction        | 200 edits, 8 MiB carried                               |
| `patch`   | `edit` and `read` | Text edits the service applies, as one transaction     | 50 files, 200 edits a file, 8 MiB opened, 8 MiB a file |
| `query`   | `read`            | Lines that hold a text                                 | 200 matches, 200 files and 8 MiB opened a page         |
| `members` | `read`            | Who the workspace is shared with                       |                                                        |
| `share`   | `edit`            | Replaces who it is shared with                         | 64 members                                             |

A call over a bound is refused as `too_large`, or answers a page and a cursor. A
page of `files`, `changes` or `query` may be short or empty and still name a
next page, because it stops after looking at 20,000 paths whatever the caller
may read of them. A host can lower that number (`pageInspect`).

A cursor never names a path the caller may not read. When a page ends at such a
path, the cursor is the path's place in the base, `{ position }`: its number
among the base's paths, which never changes and which only the service can turn
back into a path. It tells the caller how many paths the base holds before that
place and nothing else. A hidden path that only the workspace holds has no such
number, so a page that would end there goes on to the next path that has a place
or that the caller reads. Such a page looks at more paths than the bound. So
does a page that passes base paths the workspace deleted, which it does not
count. Neither run is longer than the workspace's own list of changed paths,
which the service holds in memory, so the bound a host can rely on is 20,000
paths and that list.

`read` answers at most 8 MiB. A file is cut where the budget runs out and says
its whole size, and files after it come back `deferred`. The client's `readFile`
asks again from where the last answer stopped.

`patch` exists so the change travels and not the file. The caller sends
`{ find, replace }` pairs. `find` must occur exactly once, or at least once with
`all`. The service opens the file, applies the edits in order and seals the
result. Any edit that fails refuses the whole transaction with `patch_failed`
and says which edit of which file, and why: `no_match`, `ambiguous`, `binary` or
`missing`. A patch needs two scopes, because the service reads with `read` and
seals with `edit`. So the request carries a second proof for `read` over the
same paths, as the migration's `patches` step does. A file is edited as the text
its bytes decode to, and a byte order mark at its start is kept. A replacement
of every match is sized before it is built, so a short text replaced many times
by a long one is refused as `too_large` without the service building the result.

`query` matches text as it stands. It takes no pattern syntax, because a pattern
a caller chooses can make one request cost without bound on a shared service. It
skips binary files. A page opens at most 8 MiB: it ends before a file that does
not fit what is left of that budget, and the next page starts with that file. A
file that holds more than a whole page opens is not decrypted. The answer names
it under `skipped`, and the caller reads it in slices to search it.

A file edit writes or deletes. A move is a read, a write and a delete for now,
because the seal binds content to its path, so moving a file means sealing it
again.

## 7. Errors

Every refusal has a stable code, a message for people and, where the caller
needs them to recover, details. Over HTTP it is
`{ "error": code, "message": …, "details": … }` with the status below.

| Code                   | Status | Meaning                                                    | Details                             |
| ---------------------- | ------ | ---------------------------------------------------------- | ----------------------------------- |
| `malformed`            | 400    | The request does not have the shape its call takes         |                                     |
| `unsigned`             | 401    | No credential token or proof                               |                                     |
| `not_found`            | 404    | No workspace with that id that the caller may reach        |                                     |
| `unknown_base`         | 404    | The view or version does not exist                         |                                     |
| `scope_denied`         | 403    | A path outside the caller's membership or credential       | `path`                              |
| `not_owner`            | 403    | Only the owner changes membership                          |                                     |
| `wrong_state`          | 409    | The service does not serve this repository                 |                                     |
| `stale_write`          | 409    | An expectation does not hold                               | `seq`, `conflicts` or `expected`    |
| `stale_members`        | 409    | The membership moved                                       | `version`                           |
| `retry_reused`         | 409    | A retry id came back with another request                  | `seq` or `workspace`                |
| `conflict`             | 409    | The workspace kept moving; send the request again          |                                     |
| `too_large`            | 413    | Over a bound                                               | `limit`, `path`                     |
| `patch_failed`         | 422    | A text edit did not apply                                  | `path`, `reason`, `edit`, `matches` |
| `expectation_required` | 428    | A shared workspace needs an expectation                    | `seq`                               |
| `invalid_record`       | 500    | A stored record is missing or not what its place calls for | `path`                              |

`invalid_record` is a fault in the store and not something the caller did. The
handler answers it with 500 and passes it to the host's `onError`, as it does
anything it cannot name, and ThadHub's tenant object logs it.

The authority's codes pass through unchanged: `expired`, `revoked`, `bad_proof`,
`replayed`, `stale_proof`, `policy_denied` and the rest answer 403. An agent
branches on the code. `expired` means open a new session, `stale_write` means
read and decide, `conflict` means send the same request again.

## 8. Sessions

A session is a credential for one key: short-lived, scoped, and useless without
the key. The three session calls put what the authority already does behind
routes.

- **Open.** A policy member signs an issue request for an agent key it runs. The
  credential is an agent session cut from the member's own grants, with the
  agent kind's lifetime: 15 minutes unless asked, an hour at most.
- **Check.** `session` authorizes the credential for a scope without doing
  anything, and answers who it is for, the paths it reaches and when it expires.
  It refuses with the reason as its code.
- **Close.** The holder, the member behind it or a tenant admin signs a
  revocation. The credential is refused from the next call on, in every process.

A credential that expires in the middle of a task is refused as `expired`. The
agent asks its member for a new session under the same key and goes on. The
workspace belongs to the key, so nothing is lost.

## 9. Requests

Every call is one POST whose body and answer are store records, which are JSON
that keeps byte arrays intact. The routes, under a prefix the host chooses:

```text
/<tenant>/issue                          open a session
/<tenant>/revoke                         close one
/<tenant>/<repo>/workspaces/<call>       session, create, list
/<tenant>/<repo>/workspaces/<id>/<call>  the calls on one workspace
```

A workspace call carries the credential token and a proof in two headers. No
bearer secret travels. The proof is the holder key's signature over one action,
with a timestamp and a nonce the authority consumes.

The action is worked out from the call and its input by `actionFor`, the same
function on both sides: the scope the call needs, over the exact paths a read,
write or patch names, and otherwise over the patterns the caller says its
credential covers. The action also carries a digest of the method, the path and
the body. So a proof fits one request. A changed body, another workspace's path
or a second send is refused.

A host with its own transport hands calls to `callWorkspace` and must pass that
digest, worked out from what it received. A call with none is refused as
`malformed` before its proof is spent. Without a digest the action names only a
scope and paths, so a proof for a write to one workspace would also pass for
other content, or for another workspace of the same key, at the same paths.

These are the bytes ThadHub's migration steps already sign
(`thaddeus.hub.request.v1`), so one signing scheme serves both.

`WorkspaceClient` is the SDK. Each method is one signed request, and a refusal
is thrown as a `WorkspaceRefusal` with the code, the status and the details.
Calls that change something take a retry id, and the client makes one when it is
given none. It does not hand that id back, so a caller that may have to send a
request again makes the id itself and passes it. To retry after a lost answer,
it sends the same call with the same id.

## 10. Several processes

Nothing a process caches decides anything. Before each call a process reads the
workspace's membership log and journal forward from what it holds, which is two
reads that find no key when nothing changed. A process that never saw the
workspace reads its journal from the start, as many entries at a time as it has
found so far, up to 32. A journal of one entry costs two reads, and one of a
hundred costs under two hundred in eight rounds.

Whether the repository is served is read the same way. `Migrator.served` lists
the migration state log once per repository and process, then reads it forward,
which is one read that finds no key until a rollback or a new cutover appends a
state. `Migrator.status` lists the log on every call, and a backend without
ordered keys, such as `FileBackend`, answers a listing by walking the whole
store.

Inside one process a workspace's transactions take turns. Across processes the
journal's atomic create orders them. The loser of a create reads what won,
checks its expectations again and tries the next sequence. It does not seal its
files a second time. After 32 lost rounds it refuses with `conflict`, and the
caller sends the same request again with the same retry id. Of k processes
appending to one workspace at once, a write loses every round with a chance of
((k - 1) / k) to the 32nd power.

| A process died after              | What is left                          | What happens next                                |
| --------------------------------- | ------------------------------------- | ------------------------------------------------ |
| sealing content, before the entry | sealed files nothing points at        | the workspace is as it was; the retry commits    |
| creating the journal entry        | the transaction, unacknowledged       | every reader sees it; the retry answers from it  |
| creating the workspace's record   | the workspace, with no index entries  | the retry returns it and writes the entries      |
| creating a membership version     | the version, with stale index entries | every process uses it; the retry fixes the index |

Journal and membership appends are atomic creates, which `FileBackend` makes
with a hard link, so they hold between processes over one directory. The
authority's own rule still stands: several service processes need a backend
whose conditional writes are `shared`.

## 11. ThadHub

ThadHub serves the same calls from each organization's tenant object, under the
routes its migration steps already use:

```text
POST /api/trusted/:org/issue                           open a session (existing)
POST /api/trusted/:org/revoke                          close one (new)
POST /api/trusted/:org/:repo/workspaces/<call>         (new)
POST /api/trusted/:org/:repo/workspaces/<id>/<call>    (new)
GET  /api/workspaces/:org/:repo                        for admins, in the browser (new)
```

The address names the organization by its handle and the signed action by its
tenant ID, as for a migration. The Worker reads the body, works out the action
and who pays, and hands the call to the tenant object, which authorizes it and
runs it. An agent's key does not have to be linked to a user. Its requests are
charged to the user behind the member key that opened its session.

- Workspace calls count in route group `machine`, against the organization's and
  the user's transfer limits.
- The calls that store something (`create`, `write`, `patch`, `share`) are
  refused at the organization's storage limit, by the tenant object, after it
  has authorized the request. A caller without a credential learns nothing of
  the limit. Reads go on at the limit. So does a request sent again: it is
  answered from what it committed, so a write that committed just under the
  limit still gets its answer. A `create` or `share` sent again also writes the
  index entries of what it committed once more, a few dozen bytes each, without
  that check: they belong to a change the limit already let through.
- `GET /api/workspaces/:org/:repo` answers every workspace of a repository to
  the organization's admins: its name, base version, owner key, sequence,
  changed-path count and how many keys it is shared with. It names no path and
  holds no content. For a private repository the admin needs a read grant on it,
  and anyone else gets the shared 404, as on the repository's own pages. The
  tenant object answers nothing without an authorization from the authority, and
  being an admin is a fact of ThadHub's database, not a grant. Grants are set on
  the members page. A public repository is read through its public reader, so
  any admin of the organization gets the list.

That JSON is how ThadHub shows workspace state today. A page for it is THA-154,
and it needs a design first.

## 12. Cost

What each call costs, and what it scales with:

| Call                      | Scales with                                        |
| ------------------------- | -------------------------------------------------- |
| `create`                  | nothing: a head record read and three small writes |
| `write`, `patch`          | the files in the transaction and their bytes       |
| `read`                    | the files read and their bytes                     |
| `files`, `changes`        | the page                                           |
| `query`                   | the files and bytes one page opens                 |
| first use of a base       | the repository's file count, once per process      |
| first use of a workspace  | its journal's length, once per process             |
| first use of a repository | two listings, once per process                     |

The "once per process" rows are the honest limits. A revision is stored as one
record that lists every path, so the first read or write in any workspace on a
base loads that record. It is parsed once and kept for every workspace on that
base, and an object cache (THA-70) keeps the bytes across restarts. A revision
format that reads one directory at a time would remove the cost, and that is a
format change this issue does not make.

A journal is never compacted here, so a workspace with many transactions costs a
process that has not seen it one read per entry. THA-157 owns retention.

The two listings are the view's head records and the migration state log. On S3
and on ThadHub's SQLite a listing by prefix is indexed. On `FileBackend` it
walks every key, so there the first call of a process costs what the store's
size costs: 0.9 s for a 10,000-file repository in the measurement below. `list`
and a host's overview list an index by prefix on every call and share that cost
on `FileBackend`.

Every call also pays seven reads that find no key when nothing changed: the
tenant's policy and revocation logs twice, once for the proof and once when the
service rechecks the authorization, the migration state log, and the workspace's
membership and journal. Each file a call opens or seals adds the key-custody
recheck and one audit record. Each proof a call carries stores one replay nonce,
which the authority spends through the backend: one a call, two for a patch. A
backend keeps its index of spent nonces in memory, and the first signed call of
a new process rebuilds it with one read per nonce still stored. That is the
authority's cost on any signed call, and the measurement below leaves it out.

The [verification](../../tha-152-verification.md) has the numbers: backend
reads, writes and bytes per call at several repository sizes, warm and cold, and
the bytes on the wire. They describe one machine and are not capacity claims.

## 13. Decisions taken without a grill round

The issue was worked end to end without a planning conversation. A reviewer
should check these first:

1. One new package, with the service, the HTTP handler and the client together.
2. A workspace opens only on a cut-over migrated repository.
3. The owner is the key that signed the create. Neither the member behind an
   agent session nor a tenant admin reaches a workspace unless it is shared with
   them.
4. A workspace's records live under the repository's trusted prefix, so a
   rollback of the repository deletes its workspaces. A workspace belongs to one
   cutover, and none survives into the next (section 2).
5. A journal entry names no revision and is not signed (section 3).
6. A shared workspace requires an expectation on every edit; an unshared one
   does not (section 4).
7. Sessions are the authority's agent sessions behind routes, not a new kind of
   record (section 8).
8. `query` is a literal text search and `patch` an exact text replacement.
9. One file and one call carry at most 8 MiB. ThadHub's tenant object runs in
   128 MB, and a request body arrives as base64 inside JSON.
10. ThadHub counts workspace calls in the existing `machine` group and shows
    workspaces as JSON to admins only. It gets no new page.
11. `@thaddeus.run/migrate` gains `Migrator.served` and exports the key and
    record shapes of the trusted format (`contentKey`, `factsKey`,
    `revisionKey`, `StoredContent`), so workspaces write the records the
    migrator writes. `@thaddeus.run/authority` exports `assertPath`,
    `assertPattern` and `reaches`.

## 14. Limits

- A workspace's base never moves (THA-11).
- Nothing deletes a workspace or its journal (THA-156, THA-157).
- The first use of a base in a process loads the whole revision (section 12).
- A file over 8 MiB that came in with a migration can be read in slices and
  cannot be patched or replaced through a workspace.
- Renaming a file seals it again under its new path.
- The gate boundary of section 5: a call in flight when a membership change is
  written may still commit.
- One hot shared workspace written from many processes can answer `conflict`
  (section 10). ThadHub runs one tenant object per organization, so it never
  does there.
- A process that has not seen a workspace reads its whole journal before it
  answers anything about its files (section 10), also for one row of a host's
  overview. Nothing checkpoints a journal yet (THA-153).
- `list` and a host's overview read all of a key's index entries before they cut
  a page, because a backend lists a prefix whole. A page still opens at most 100
  workspaces.
- The 8 MiB a patch opens is counted for one attempt. A patch that starts over
  because another process committed first opens again only the files that commit
  changed, one at a time.
- `FileBackend` orders a workspace's writes between processes, but the
  authority's nonce store does not, so run one process per directory.
