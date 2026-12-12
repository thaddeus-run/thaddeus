# THA-169 an agent drives Thaddeus through structured calls

**Date:** 2026-12-12 **Status:** Implemented **Issue:** build order 025a, GitHub
[#265](https://github.com/thaddeus-run/thaddeus/issues/265), Linear THA-169
**Verification:**
[`docs/tha-169-verification.md`](../../tha-169-verification.md) **Builds on:**
[THA-152 remote workspace API](2026-12-10-tha-152-remote-workspace-api-design.md)

## Intent

THA-152 let an agent open a workspace on the trusted service and read and edit
there. It stopped short of a whole change: nothing named a result, nothing
landed it, the CLI printed text for most commands, and an agent needed code of
its own to sign requests. This issue closes those gaps, so an external agent
does a whole change through structured calls: open a workspace, read, edit,
checkpoint, propose, land. It scrapes no text and needs no checkout.

| Criterion                                                             | Where                          |
| --------------------------------------------------------------------- | ------------------------------ |
| Every CLI command takes `--json` with one documented shape and codes  | Section 6, `docs/cli-json.md`  |
| What the CLI does against a server is in the SDK and HTTP API         | Section 6                      |
| An MCP server with workspace, file, query, checkpoint, proposal tools | Sections 4 and 5               |
| A change costs what the change is; measured on a populated repository | Section 7 and the verification |
| A checkpoint is created on the service, with no push                  | Sections 1 and 2               |
| An agent guide and a skill, tested on a fresh agent                   | Section 8 and the verification |
| Two machines, mid-change expiry, a stale base, a retry after loss     | The verification               |

## 1. Checkpoints

A checkpoint is a named, durable binding of a workspace's exact content to the
journal entry that produced it (the term in `CONTEXT.md`). It is one record in a
new log beside the journal:

```text
CheckpointRecord {
  workspace, seq           1, 2, 3, … with no gaps
  name                     used once in a workspace
  journal { seq, entry }   the journal entry whose content it binds
  base                     the workspace's base
  revision                 revisionId of the content: the base with changes applied
  changes [{path, before, after}]  every path that differs from the base
  retry, actor, at, id
}
```

It lists only the changed paths, so it costs what the change costs. Its revision
id hashes every path, which the service works out in memory from the base it
holds; it writes no revision record. A checkpoint sent again with its retry id
answers the one it created. Another request with that id is `retry_reused`,
another checkpoint with that name `name_taken`, and an `expect: {seq}` that no
longer holds `stale_write`.

A checkpoint is created on the service by the call that asks for it. There is no
local state and nothing to push.

## 2. Proposals and landings

`propose` offers a checkpoint for landing on the view its workspace's base came
from. The proposal fixes the candidate (`CONTEXT.md`): the base's head record,
the checkpoint's revision and the paths it changes. Its id is a digest of the
candidate and the checkpoint, not of who proposed it, so two processes that
propose one checkpoint at once write the same proposal, and proposing again
answers it.

`propose` reads the view's head first. If the view has moved past the base, it
is refused as `stale_base` with where the view is now, since no landing of the
candidate could succeed. A checkpoint that changes nothing is `no_changes`.

`land` takes a proposed checkpoint under an `integrate` authorization:

1. If the version after the base already holds this proposal's landing, answer
   it. A landing sent again after a lost answer, by any key, lands nothing.
2. If the view has moved past the base, refuse as `stale_base`.
3. Run the host's storage check.
4. Write the new version's revision record (create-once, in the migrator's
   format) and keep it parsed in this process as a base.
5. `Authority.land` with the proposal's id as the attempt. Its compare-and-swap
   decides between two landings from one base. If it answers `stale_head`, look
   for this proposal's landing once more, then refuse as `stale_base`.

The caller must reach the workspace, as its owner or any member, or be the
member whose grants the owner's session was cut from, and its credential must
hold `integrate` over every changed path. A path outside it is refused before
the revision record is written. Landing rules, evidence and vetoes are the
authority's, unchanged; their codes (`requirements_unmet`, `vetoed`,
`stale_evidence`) pass through, and `evidence` ids can be given.

A landed version is an ordinary version of the view. ThadHub's file, versions
and change pages read it as they read a migrated one; the change page builds the
patch from both sides, as for a repository migrated before patches were stored.
A rollback of the repository is refused once a landing went past what was
migrated (`diverged`), which is the migrator's existing rule.

The new codes:

| Code                 | Status | Meaning                                       | Details                |
| -------------------- | ------ | --------------------------------------------- | ---------------------- |
| `stale_base`         | 409    | The view moved past the workspace's base      | `view`, `base`, `head` |
| `name_taken`         | 409    | The workspace has a checkpoint with that name | `checkpoint`           |
| `not_proposed`       | 409    | `land` names a checkpoint nobody proposed     | `checkpoint`           |
| `unknown_checkpoint` | 404    | No checkpoint by that name or number          |                        |
| `no_changes`         | 422    | The checkpoint holds what its base holds      | `checkpoint`           |

## 3. Calls

Four calls join the twelve of THA-152, in the same package, handler and client,
under the same rules (one signed POST, the action from `actionFor`):

| Call          | Scope       | What it does                                   | Stores                           |
| ------------- | ----------- | ---------------------------------------------- | -------------------------------- |
| `checkpoint`  | `edit`      | Names the workspace's content                  | one record                       |
| `checkpoints` | `read`      | The checkpoints in order, with their proposals | nothing                          |
| `propose`     | `edit`      | Offers a checkpoint for landing                | one record                       |
| `land`        | `integrate` | Lands a proposed checkpoint                    | a revision record, a head record |

All but `checkpoints` are in `STORING_OPS`, so ThadHub refuses them at the
storage limit after authorizing them. ThadHub needed no code for them: its
routes take every call `OPS` lists.

## 4. The MCP server

`@thaddeus.run/mcp` is a Model Context Protocol server over stdio, run as
`thaddeus mcp --credential <file>`. It has one tool per workspace call, named as
the call is, so the HTTP route, the SDK method and the tool share one name and
one set of codes. A tool translates only file bytes (UTF-8 `text`, else
`base64`); everything else is the service's answer. A refusal is a tool result
with `isError` and `{"error": {code, message, status, details}}`, and the
message ends with what to do for the codes an agent can act on. A call whose
request or answer broke off on the network is `unreachable`, and safe to send
again; arguments of the wrong shape are `malformed` before anything is sent;
anything else is `failed`, which sending again repeats. A `read` through the
server answers at most 64 KiB of content, shared among its files, because an MCP
client puts the answer into the model's context and caps it; a file cut short
says its whole size and `next`, the byte offset to read on from.

It implements `initialize`, `ping`, `tools/list` and `tools/call` for protocol
versions 2024-11-05, 2025-03-26 and 2025-06-18 (a 2025-03-26 batch gets one
array of answers), and sends `instructions` that state the rules of section 4 of
the agent guide. It uses no MCP SDK: the transport is newline-delimited
JSON-RPC, a few dozen lines, and the CLI binary stays free of another dependency
tree.

## 5. One credential

An agent gets one file, `thaddeus.agent-credential` version 1: the service's
address and DID, the tenant and repository, the agent key's DID and seed, the
session token and its expiry, and the scopes and paths it was cut for. Each call
is signed by that key, and the service checks every call against the session.

`thaddeus hub agent <org>/<repo>` writes it from a member's linked machine: it
makes a new agent key, opens an agent session for it on the hub's issue route
(cut from the member's grants, as THA-152's sessions are), and writes the file
readable by its owner only. `--renew <file>` opens a new session for the same
key and replaces the token in the file. It asks for the grant signed into the
old token, checked against the service this machine linked to, and never for the
file's own fields, which the agent can edit. The MCP server reads the file again
whenever it changes, so an agent whose session expired mid-change goes on in the
same workspaces once it is renewed.

## 6. The CLI and the SDK

Every CLI command takes `--json`. With it, stdout holds one JSON value, or JSON
lines with a `type` field for the commands that stream (`watch`, `serve`,
`hub login`, `hub migrate`). A failure prints
`{"error": {"code", "message", "status"?, "details"?}}` with the exit code the
command uses today. The keyless server now gives every refusal a `code` beside
its message, and `@thaddeus.run/client` throws `ServerRefusal` with it, so a
code reads the same from the HTTP API, the SDK and the CLI.
[`docs/cli-json.md`](../../cli-json.md) lists every command's shape, every code,
and which SDK method and HTTP route each server operation uses.

## 7. Cost

The criterion is that an agent that edits three files sends and receives those
three files. On the wire that holds: `read` answers the files asked for, `patch`
sends the edits, and `checkpoint`, `propose` and `land` send names and ids and
answer records of a few hundred bytes, whatever the repository holds.

Two costs grow with the repository, both on the service:

- `land` writes the new version's revision record, which lists every path. A
  revision format that stores one directory at a time would make it the size of
  the change; this issue does not change the format.
- The first call on a base a process has not seen loads that base's revision
  record (THA-152, section 12). The process that landed a version keeps its
  revision, so the next workspace on it pays nothing there.

A checkpoint computes the revision id in memory over every path, which is CPU in
proportion to the repository, and no storage.

## 8. The guide and the skill

[`docs/agent-guide.md`](../../agent-guide.md) is for the person who sets an
agent up and for the agent: getting a credential, connecting Claude Code, Codex
or another client, the change step by step, the rules, every refusal and what to
do, the costs, the SDK and HTTP, and the limits.
[`skills/thaddeus-workspace`](../../../skills/thaddeus-workspace/SKILL.md) is
the short form an agent loads, installed with
`bunx skills add thaddeus-run/thaddeus --skill thaddeus-workspace`.

## 9. Decisions taken without a grill round

The issue was worked end to end without a planning conversation. A reviewer
should check these first:

1. "Propose" offers a checkpoint for landing and fixes its candidate; `land` is
   a separate call needing `integrate`. An agent with `integrate` does both.
2. Landing is in scope, though the issue names only "checkpoint, propose": a
   stale base cannot be exercised until something lands, and a proposal nobody
   can land is not a whole change.
3. A checkpoint stores the changed paths, not a revision record. The record is
   written at landing, the one point a reader needs it.
4. One checkpoint, one candidate, one proposal: the proposal id hashes the
   candidate, and the landing attempt is the proposal id.
5. `propose` refuses a stale base rather than recording a proposal that cannot
   land. Moving the workspace to the new base is THA-11; the refusal says where
   the view is so the agent can start a new workspace there.
6. `land` maps the authority's `stale_head` to `stale_base`, so an agent sees
   one code for one situation.
7. A key may land a workspace's proposal with `integrate` if it owns the
   workspace, is a member, or is the member whose grants the owner's session was
   cut from: the person who runs an agent lands what the agent proposed without
   a share. Any other integrator needs the workspace shared with it.
8. The MCP server is written without an SDK, as one package the CLI wraps.
9. The tools take the service's call names unprefixed; an MCP client prefixes
   them with the server's name.
10. `retry` is required on the MCP tools that take one, though the SDK makes one
    when it is left out: an id the agent never saw cannot be sent again after a
    lost answer.
11. The credential file holds the key's seed. The token alone does nothing, and
    one file is what the issue's "one credential" asks for.
12. The keyless server keeps its routes and its `error` message field; `code` is
    added beside it.

## 10. Limits

- A workspace's base never moves; after `stale_base` the change is made again in
  a new workspace (THA-11).
- A landing writes a revision record that lists every path (section 7).
- Nothing deletes checkpoints or proposals (THA-156, THA-157).
- `checkpoints` reads the whole checkpoint and proposal logs of a workspace the
  first time a process sees it.
- Approvals and check results are recorded through the authority; the workspace
  API has no call for them yet ([050] review and integration queue).
- A landing holds its repository against a rollback through the migrator's lock,
  which is one process's own. A rollback in another process that shares the
  backend can still race a landing there.
