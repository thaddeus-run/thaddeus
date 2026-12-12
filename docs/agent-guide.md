# Agent guide: change a repository with no checkout

An agent can make a whole change to a Thaddeus repository through structured
calls. It opens a workspace on the service, reads and edits files there,
checkpoints the result, proposes it and lands it. It never clones, never pushes
and never parses terminal output. Every answer is JSON and every refusal has a
stable code.

This guide is for the person who sets an agent up and for the agent itself. The
[`thaddeus-workspace` skill](../skills/thaddeus-workspace/SKILL.md) is the short
form an agent loads.

It works on repositories a trusted service holds, such as one moved into ThadHub
with `thaddeus hub migrate`. A keyless `thaddeus serve` server has no remote
workspaces; an agent there uses the CLI with `--json`
([cli-json.md](cli-json.md)).

## 1. Give the agent one credential

A member of the organization, on a machine linked with `thaddeus hub login`,
opens a session for a new agent key and writes it to one file:

```sh
thaddeus hub agent acme/web --scope read,edit --ttl 1h --out ./agent.json
```

The file holds the agent's own key, the session credential cut from the member's
grants, the service's address and the repository. It is written readable by its
owner only. Treat it as a secret, and give each agent its own: the key that
creates a workspace owns it.

- `--scope` takes `read`, `edit` and `integrate`. With `integrate`, the agent
  can land its own changes. Without it, the agent proposes and reports the
  workspace and checkpoint, and you land it yourself: the member whose grants an
  agent's session was cut from may land what the agent proposed, with no share.
- `--paths src/**,docs/**` narrows the session to those paths, `--except` leaves
  paths out. The session never reaches past the member's own grants.
- `--ttl` is at most an hour for an agent session; the default is 15 minutes.

When the session runs out, the member renews it for the same key:

```sh
thaddeus hub agent --renew ./agent.json --ttl 1h
```

That writes a new token into the same file. The agent's workspaces belong to its
key, so nothing is lost, and a running MCP server picks the new token up on its
next call. The renewal asks for the repository, scopes and paths the service
signed into the old session, never what the file says, so an agent that edits
its own file cannot widen what it may do. Only the member that opened the
session can renew it.

## 2. Connect the agent

`thaddeus mcp` is a Model Context Protocol server over stdio for one credential
file.

Claude Code:

```sh
claude mcp add thaddeus -- thaddeus mcp --credential /abs/path/agent.json
```

or in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "thaddeus": {
      "command": "thaddeus",
      "args": ["mcp", "--credential", "/abs/path/agent.json"]
    }
  }
}
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.thaddeus]
command = "thaddeus"
args = ["mcp", "--credential", "/abs/path/agent.json"]
```

Any other MCP client starts the same command. Then install the skill, so the
agent knows the rules below without reading this page:

```sh
bunx skills add thaddeus-run/thaddeus --skill thaddeus-workspace
```

## 3. Make a change

The tools have the names of the service's calls. A whole change is this, each
step one tool call:

```text
session      what the credential may do, and until when
create       a workspace on the newest version of main
files        list paths, a page at a time, optionally under a prefix
query        find lines that hold a text
read         read files, each with its content id
patch        replace exact text in files, on the service
write        write or delete whole files
checkpoint   name what the workspace holds now
propose      offer a checkpoint for landing on main
land         make it main's next version (needs integrate)
```

For example, renaming a function in two files:

```json
{"name": "create", "arguments": {"name": "rename run", "retry": "rename-run-ws"}}
{"name": "query", "arguments": {"workspace": "<id>", "text": "run("}}
{"name": "patch", "arguments": {"workspace": "<id>", "retry": "rename-run-1", "files": [
  {"path": "src/lib.rs", "edits": [{"find": "pub fn run()", "replace": "pub fn start()"}]},
  {"path": "src/main.rs", "edits": [{"find": "run();", "replace": "start();"}]}]}}
{"name": "checkpoint", "arguments": {"workspace": "<id>", "name": "renamed", "retry": "rename-run-cp"}}
{"name": "propose", "arguments": {"workspace": "<id>", "checkpoint": "renamed"}}
{"name": "land", "arguments": {"workspace": "<id>", "checkpoint": "renamed"}}
```

`land` answers the version it wrote. ThadHub shows it on the repository's
versions page like any other version.

## 4. Rules that keep a change safe

**Choose a retry id for every change.** `create`, `write`, `patch` and
`checkpoint` take a `retry` id you choose, unique per request. If a call fails
without an answer (a timeout, a closed connection, the `unreachable` code), send
the same call again with the same id. The service answers from what it committed
and never applies it twice. `propose` and `land` need no id: the same checkpoint
always proposes the same candidate, and a landing's attempt is the proposal's
id.

**Name what you expect.** `read` and `files` answer each file's `contentId`.
Pass it as `expect` when you write or patch that file. If someone changed the
file since you read it, the call is refused as `stale_write` and says what the
path holds now; nothing of the call applies. Use `expect: null` for a file you
create. A workspace you share refuses edits that name no expectation.

**Prefer `patch` to `write`.** A patch sends the text to find and its
replacement, so a one-line change to a large file costs a few hundred bytes. A
`find` must occur exactly once in the file, or at least once with `all: true`.

**Checkpoint what you saw.** `checkpoint` with `expect: {"seq": n}` names the
workspace only if it is still at the sequence your last call answered.

**One workspace per change.** A workspace stays on the version it was opened on.
After a landing, open a new one for the next change.

## 5. When a call is refused

A refusal is a tool result with `isError` set:

```json
{
  "error": {
    "code": "stale_write",
    "status": 409,
    "message": "…",
    "details": {
      "seq": 3,
      "conflicts": [{ "path": "src/a.rs", "expected": "…", "actual": "…" }]
    }
  }
}
```

Branch on `code`, never on the message.

| Code                   | What happened                                      | What to do                                                                                   |
| ---------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `expired`              | The session ran out                                | Ask for `thaddeus hub agent --renew`, then send the same call again                          |
| `revoked`              | Someone ended the session                          | Stop and tell the person who runs you                                                        |
| `unreachable`          | No answer came back; the call may have applied     | Send the same call again with the same retry id                                              |
| `malformed`            | The arguments do not have the shape the tool takes | Fix them against the tool's schema; nothing was sent                                         |
| `failed`               | The MCP server could not run the call              | Sending it again fails the same way; report it                                               |
| `stale_write`          | A path or the sequence moved since you read it     | Read again, decide, write with the new content id                                            |
| `expectation_required` | A shared workspace needs `expect` on every edit    | Read the file and pass its content id                                                        |
| `stale_base`           | Main moved past your workspace's base              | `create` a workspace on the newest version, redo the change there, checkpoint and propose it |
| `patch_failed`         | A `find` was not found, or found more than once    | Read the file; make the `find` text unique                                                   |
| `conflict`             | The workspace kept moving under the call           | Send the same call again                                                                     |
| `scope_denied`         | Outside your session's scopes or paths             | Stay inside what `session` answers; ask someone with `integrate` to land                     |
| `not_found`            | No workspace with that id that your key reaches    | `list` your workspaces                                                                       |
| `name_taken`           | A checkpoint already has that name                 | Choose another name                                                                          |
| `not_proposed`         | `land` before `propose`                            | Propose it first                                                                             |
| `no_changes`           | The checkpoint holds what the base holds           | Make a change first                                                                          |
| `retry_reused`         | The retry id went with another request before      | Use a new id for a new request                                                               |
| `too_large`            | Over a bound of one call                           | Split it, or read the file in slices                                                         |
| `storage_limit`        | The organization is at its storage limit (ThadHub) | Stop and tell the person who runs you                                                        |
| `requirements_unmet`   | Main's landing rule wants approvals or checks      | Leave the proposal for a reviewer                                                            |
| `vetoed`               | A reviewer's veto covers a changed path            | Leave the proposal for a reviewer                                                            |

The full list, with HTTP statuses, is in section 7 of the
[workspace API design](superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
and in
[the design for this guide](superpowers/specs/2026-12-12-tha-169-agent-structured-api-design.md).

## 6. What a change costs

A change costs what the change is, not what the repository is. Measured on one
machine at 1,000 and 10,000 files (`bench workspaces`; the numbers are in
[the verification](tha-169-verification.md)), a change to three 2 KiB files sent
and received about the three files and a few hundred bytes a call, the same at
both sizes. Two costs do grow with the repository, and both are on the service,
not on the wire:

- `land` writes the new version's revision record, which lists every path: about
  94 KB for 1,000 files.
- The first call on a base a service process has not seen loads that base's
  revision record once. The process that landed a version keeps it, so the next
  workspace on that version pays nothing there.

## 7. Without MCP

The tools are the HTTP API and the SDK under the same names.

- **SDK.** `WorkspaceClient` in `@thaddeus.run/workspace` has one method per
  call: `create`, `read`, `patch`, `checkpoint`, `propose`, `land` and the rest.
  A refusal throws `WorkspaceRefusal` with `code`, `status` and `details`.
- **HTTP.** Each call is `POST <service>/<tenant>/<repo>/workspaces/<call>`, or
  `…/workspaces/<id>/<call>` for one workspace, with the credential token in
  `x-thaddeus-token` and a proof signed by the agent's key in
  `x-thaddeus-proof`. The signing is in `packages/workspace/src/protocol.ts`
  (`actionFor`, `requestDigest`). A refusal answers
  `{"error": code, "message": …, "details": …}`.
- **CLI.** Every `thaddeus` command takes `--json` and prints one documented
  shape, with errors as `{"error": {"code", "message"}}`
  ([cli-json.md](cli-json.md)).

## 8. Limits

- A workspace's base never moves. After `stale_base`, the change is made again
  in a new workspace. Moving a workspace to a newer base is
  [THA-11](https://linear.app/thaddeus-run/issue/THA-11).
- `query` is literal text search. Symbol queries come with the semantic model.
- One call carries and answers at most 8 MiB, and one file is at most 8 MiB. A
  `read` through `thaddeus mcp` answers at most 64 KiB of content, so it fits in
  a model's context; a file cut short answers `next`, the byte offset to read on
  from.
- Nothing deletes a workspace, a checkpoint or a proposal yet.
- Withdrawing a repository (`thaddeus hub rollback`) is refused once a landing
  went past what was migrated, because it would lose the landed versions.
