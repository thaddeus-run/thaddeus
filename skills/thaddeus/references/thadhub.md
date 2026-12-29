# ThadHub

ThadHub, at https://hub.thaddeus.run, is the hosted web app. People sign in,
create organizations, link the keys of their machines, and read repositories
that were moved in from a Thaddeus server. Today the hub shows repositories. You
still push to the original server, and new pushes do not reach the hub on their
own.

A Thaddeus server you run with `thaddeus serve` holds no keys. ThadHub holds
keys: `hub migrate` decrypts every file of every version of every branch on the
source server, on this machine, and sends it to the hub as plaintext, which the
hub stores under its own keys. That includes a tracked `.env`, and files deleted
from the current tree but present in an earlier version. Moving a repository in
is the user's decision. Before you migrate:

1. Work in a working copy of the repository you will migrate, on the server you
   will name in `hub migrate`. `thaddeus status` names its branch.
2. `thaddeus log` lists the history of the branch of the copy you run it in. Run
   `thaddeus pull` and `thaddeus log` in the copy of `main`.
3. Run `thaddeus branch`. For each other branch, run `thaddeus pull` and
   `thaddeus log` in its workspace. `thaddeus workspace <branch>` opens one as a
   new directory, so tell the user you are creating it.
4. Show the user the paths from every branch. If you could not read a branch,
   say which one, and that its files go to the hub too. Then get a yes.

## What the user does in the browser

You cannot do these. Tell the user which page to open:

| Task                                            | Page                      |
| ----------------------------------------------- | ------------------------- |
| Sign in                                         | `/sign-in`                |
| Create an organization                          | `/new`                    |
| Approve a `hub login` code                      | `/link`                   |
| See or remove linked machine keys               | `/settings/keys`          |
| Add members, set read grants and "except" paths | `/<org>/settings/members` |
| Rename the organization's handle                | `/<org>/settings/general` |
| See storage and transfer against the limits     | `/<org>/settings/usage`   |
| See your own transfer against your limit        | `/settings/usage`         |
| Make a repository public or private             | `/<org>/<repo>/settings`  |

A repository's files are at `/<org>/<repo>`, its versions at
`/<org>/<repo>/changes`, and the signed "why" behind a version at
`/<org>/<repo>/why/<version>`. Only an admin of the organization can move a
repository in or change its settings.

## Link this machine

Only the user runs `thaddeus hub login`, in their own terminal. Login reads the
identity and saves the hub link under `$HOME/.config/thaddeus/`. The user must
use the same `HOME` you'll use for later `hub` commands.

If you use a [separate key](collaboration.md#run-with-your-own-key), give the
user the exact directory to set as `AGENT_HOME` in their terminal. Ask them to
run `HOME="$AGENT_HOME" thaddeus hub login`. Keep using `HOME="$AGENT_HOME"` for
every later `thaddeus` command with that key.

Login defaults to https://hub.thaddeus.run. Other hubs require HTTPS except on
`localhost` or `127.0.0.1`. When the terminal prints
`Open <url> and enter <code>`, the user enters the code at `/link` in a
signed-in browser. The code links that key to their account. Never ask them to
share it. Wait for them to confirm that the terminal printed
`linked <did> to <email> on <hub>` before you run the next `hub` command.

`thaddeus hub logout` deletes the saved link and keeps the identity. The hub
keeps the key linked until the user removes it at `/settings/keys`.

## Move a repository in

```sh
thaddeus hub migrate <server-url> <owner>/<repo> --to <org>/<repo>
thaddeus hub status <org>/<repo>
```

- The key on this machine must own the source repository, and the linked account
  must be an admin of the organization.
- `migrate` prints each step and ends with
  `migrated N files, cut over at version V`. It does not change the source
  repository.
- If it stops partway, run the same command again. It goes on from where it
  stopped and uploads only what the hub lacks. If the cutover happened but its
  answer was lost, the rerun prints `<org>/<repo> was already cut over at ...`
  and uploads nothing, so versions pushed since then are not on the hub. See
  "Bring newer versions in".
- `status` prints the migration's state and its time:
  `receiving evidence since`, `importing since`, `verified at`, `cut over at` or
  `rolled back at`. It reports the repository's migration whichever admin ran
  it. `<org>/<repo>: no migration` means the hub has prepared the repository but
  no migration has started. A `refused:` line means the hub would not answer
  this key for that repository, for example because the repository is not on the
  hub.

## Bring newer versions in

A second `migrate` to the same repository is refused with
`<org>/<repo> is already in ThadHub (exists)`. To show versions pushed since the
move, roll back and migrate again. Warn the user that the repository disappears
from the hub between the two commands. Rollback makes it private, so the user
must restore public access on the settings page if they want it public again.

Only the user runs rollback and answers its y/N question. They must use the same
`HOME` as login and your later hub commands. Give them the command for the
linked key.

- For the default home, use `thaddeus hub rollback <org>/<repo>`.
- For a separate key, have them set `AGENT_HOME` as they did at
  [login](#link-this-machine) and run
  `HOME="$AGENT_HOME" thaddeus hub rollback <org>/<repo>`.

Wait for the user to confirm the withdrawal. Then you may repeat
[`hub migrate`](#move-a-repository-in) with that same `HOME`.

## Withdraw a repository

[Rollback](#bring-newer-versions-in) takes the repository off the hub. The
source on the keyless server was never changed. The hub deletes its readable
copy of the files and patches but keeps the migration's evidence: the
owner-signed records it read from the source, which hold every path and every
signed why in the clear. So a rollback does not remove every trace of the
repository from the hub, and it frees only part of the storage the usage page
shows. Only the user runs it.

## Limits

Each organization has a storage limit, and each organization and each user has a
30-day transfer limit. Over a limit, `migrate` stops with `refused:` and a code:

- `storage_limit` or `storage_full` means the organization stores too much. A
  rollback frees little.
- `transfer_limit` or `user_transfer_limit` means too much transfer in the last
  30 days. Wait, or ask for a higher limit.

`status` and `rollback` work at any limit.
