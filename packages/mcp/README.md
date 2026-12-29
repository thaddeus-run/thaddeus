# @thaddeus.run/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server over the
Thaddeus remote workspace API. A coding agent opens a workspace on a trusted
service, reads, edits, checkpoints, proposes and lands a change through tool
calls. It needs no checkout and parses no terminal output.

Most people run it through the CLI:

```sh
thaddeus mcp --credential ./agent.json
```

The [agent guide](../../docs/agent-guide.md) says how to get a credential, how
to add the server to Claude Code, Codex or another MCP client, and how an agent
recovers from each refusal.

## One credential file

The server works for one agent in one repository. Everything it needs is in one
JSON file: the agent's own key, a short-lived session credential a member opened
for that key, and where the service is. `thaddeus hub agent` writes it, readable
by its owner only.

```json
{
  "v": 1,
  "type": "thaddeus.agent-credential",
  "url": "https://hub.thaddeus.run/api/trusted/acme",
  "tenant": "<tenant id>",
  "repo": "web",
  "folderProtocol": "workspace-v1",
  "service": "did:key:…",
  "did": "did:key:…",
  "seed": "<the agent key's 32-byte seed, base64>",
  "token": "<session credential>",
  "expiresAt": 1765540800000,
  "scopes": ["read", "edit"],
  "paths": ["**"],
  "principal": "did:key:… (the member who opened the session)"
}
```

The optional `folderProtocol` selects how
[folder pulls](../workspace/README.md#work-in-a-sparse-local-folder) read files.
It does not change MCP calls or grant access.

Every call is signed by the agent's key, so the token is not a bearer secret,
and the service checks every call against the scopes and paths the session was
cut for. The server reads the file again whenever it changes. When the session
expires, the member writes a new token into the same file
(`thaddeus hub agent --renew agent.json`) and the agent goes on in the same
workspaces.

## Tools

One tool per workspace call, with the names the HTTP routes and the
`WorkspaceClient` methods of `@thaddeus.run/workspace` use: `session`, `create`,
`list`, `get`, `files`, `changes`, `read`, `write`, `patch`, `query`, `members`,
`share`, `checkpoint`, `checkpoints`, `propose`,
[`queue`](../workspace/README.md#review-a-proposal), `approve` and `land`.

File content travels as UTF-8 `text`, or as `base64` when it is not text. A
tool's answer is the service's answer as JSON, in `structuredContent` and as
text. A refusal is a result with `isError` set and the service's stable code:

```json
{
  "error": {
    "code": "stale_write",
    "status": 409,
    "message": "… Read it again, decide, and write with the new content id or sequence.",
    "details": {
      "seq": 3,
      "conflicts": [{ "path": "src/a.rs", "expected": "…", "actual": "…" }]
    }
  }
}
```

A call whose request or answer broke off on the network is `unreachable`.
`create`, `write`, `patch` and `checkpoint` take a `retry` id, so sending the
same call again with the same id is safe; `propose` and `land` are safe to send
again as they are, and `share` names the membership version it replaces.
Arguments of the wrong shape are `malformed` before anything is sent. A `read`
answers at most 64 KiB of content (`READ_BYTES`), so the answer fits in a
model's context; a file cut short says its whole size and `next`, the byte
offset to read on from.

## As a library

```ts
import { serveMcp } from '@thaddeus.run/mcp';

await serveMcp({
  credential: './agent.json',
  version: '1.0.0',
  input: process.stdin,
  write: (line) => process.stdout.write(`${line}\n`),
  log: (line) => process.stderr.write(`${line}\n`),
});
```

`McpServer` takes one line at a time for a host with its own transport, and
`Tools` runs the tools without MCP.

The server implements the parts of the protocol a tool server needs:
`initialize`, `ping`, `tools/list` and `tools/call`, over stdio, for protocol
versions 2024-11-05, 2025-03-26 and 2025-06-18. It uses no MCP SDK.
