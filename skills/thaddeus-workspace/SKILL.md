---
name: thaddeus-workspace
description:
  Change a Thaddeus repository through remote workspaces, with no checkout. Use
  when you have the thaddeus MCP tools (create, read, patch, checkpoint,
  propose, land), a `thaddeus.agent-credential` file, or are asked to change a
  ThadHub repository without cloning it.
---

# Thaddeus remote workspaces

You change a repository on the service itself. A workspace is your own copy of
one version of the repository; it stores only what you change. You read and edit
there, name the result with a checkpoint, and land it. There is nothing to clone
and nothing to push. Every answer is JSON, and every refusal has a stable
`code`.

## Start

1. Call `session` with `scope: "edit"`. It says which repository and paths you
   reach and when the session expires. If it answers `expired` or `revoked`,
   stop and ask the person who runs you for a renewed credential.
2. Call `create` with a `retry` id you choose, such as `"<task>-ws"`. It opens a
   workspace on the newest version of main. Keep its `id`.

No thaddeus tools? The person who runs you adds them with one credential file:
`thaddeus hub agent <org>/<repo> --out agent.json`, then
`thaddeus mcp --credential agent.json` as an MCP server. The setup is in
`docs/agent-guide.md` of the thaddeus-run/thaddeus repository.

## The change

3. Find what to change: `files` (with `prefix`), `query` (literal text, no
   regex) and `read`. Note each file's `contentId`.
4. Edit. Use `patch` for changes to existing files: each edit is a `find` text
   that occurs exactly once and its `replace`. Use `write` for new files, whole
   rewrites and deletes, with file content as `text` (or `base64`). Pass the
   `contentId` you read as `expect`, and `expect: null` for a new file. Give
   every `patch` and `write` its own `retry` id.
5. Check your work with `read` or `changes`. The workspace answers `seq` after
   every edit.
6. `checkpoint` with a `name`, a `retry` id and `expect: {"seq": <last seq>}`.
   This names exactly what you checked.
7. `propose` the checkpoint by name.
8. `land` it, if your session has `integrate`. Otherwise report the workspace id
   and checkpoint name: the person who runs you lands it.

You are done when `land` answers a `version`, or when you have reported a
proposed checkpoint you may not land.

## Retries

A call that fails with no answer (`unreachable`, a timeout) may have applied.
Send the same call again with the same `retry` id: the service answers from what
it committed and never applies it twice. A new change gets a new `retry` id.
`propose` and `land` are safe to repeat as they are.

## Refusals

Branch on `code`. The message also says what to do.

- `stale_write`: the file moved since you read it. Read it again, redo the edit
  on what it holds now, write with the new `contentId`.
- `patch_failed`: a `find` matched no text or several places. Read the file and
  make the `find` text unique. Nothing applied.
- `stale_base`: main moved past your workspace. `create` a new workspace, redo
  the change there, checkpoint and propose that one.
- `expired`: ask for `thaddeus hub agent --renew <file>`, then repeat the call.
  Your workspaces are unchanged.
- `conflict`: repeat the same call.
- `scope_denied`: the path or call is outside your session. Stay within what
  `session` answered.
- `expectation_required`: the workspace is shared. Give `expect` on every edit.
- `storage_limit`, `revoked`, `vetoed`, `requirements_unmet`: stop and report.

## Bounds

A `read` answers at most 64 KiB of content, shared among its files; a write
carries at most 8 MiB and 200 files, and a patch takes 50 files. A listing comes
a page at a time: pass `next` back as `after`. A file too large for one read
comes back cut short with its whole `size` and `next`: read again with `offset`
set to `next`.
