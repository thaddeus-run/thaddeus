# Move branch history between Git and Thaddeus

Use the repository owner's identity and a server running `thaddeus serve`.
[Set up an identity and select a server](getting-started.md#2-create-your-identity)
first. Check `thaddeus help git` and `git --version` on the machine that runs
the migration. The examples use Git 2.53 and a POSIX shell.

## Import a Git repository

Review all local branches before you upload. The server and people who can clone
the repository can read paths and commit metadata, including email addresses and
full messages. Thaddeus encrypts file contents.

Create a new repository. Keep other writers and grants off it until you verify
the result. Point import at the root of a trusted local Git repository.

```sh
thaddeus create acme/web
thaddeus git import acme/web ./web
thaddeus clone acme/web copy
(cd copy && thaddeus branch && thaddeus log)
```

Import reads commits reachable from `refs/heads/*` and leaves Git untouched. It
ignores uncommitted changes, remote-tracking refs, tags, stashes and reflogs.
Create local branches for any remote tips you want to keep.

Each commit becomes signed file operations followed by a deletion marker at
`.thaddeus-git/<commit-id>`. The marker appears in `log` and creates no file. It
preserves the boundary even for an empty commit. The owner signs the import. The
original Git author and committer remain historical metadata. A Git name or
signature grants no Thaddeus access.

Thaddeus clones open on `main`. If Git has only `master`, `main` stays empty.
Run `thaddeus workspace master ../master-copy` inside the clone to open
`master`. Before pushing, check `thaddeus status` for tracked files that your
local ignore rules exclude.

## Export published history

Choose a new path in a private directory. The bare repository contains
plaintext, including deleted files in earlier commits.

```sh
thaddeus git export acme/web ./restored.git
git -C restored.git fsck --strict
git clone ./restored.git checkout
```

Export reads signed server branches. Push any local edits you want to include.
The CLI rebuilds each imported tree from decrypted operations and checks the
original tree and commit IDs. Git checks the result before the directory
appears. Empty views have no Git ref. HEAD selects `main` if it has commits,
otherwise the first nonempty branch.

Each native Thaddeus file operation becomes a Git commit with its author's DID,
a synthetic address at `thaddeus.invalid`, the operation time in UTC and the
author's verified intent when present. New files use mode `100644`. A branch
with several independent tips gets a merge commit under the owner's DID. Git
cannot represent grants, reviews or landing rules.

Both commands accept `--server URL` to override the saved server and `--json`
for a result like `{"repo":"acme/web","commits":5,"branches":2}`.

## Check compatibility and recover

- Use a complete SHA-1 repository with UTF-8 names and regular or executable
  files. Symlinks, submodules, empty subdirectories, control characters,
  backslashes and the path components `.git`, `.thaddeus` and `.thaddeus-git`
  are unsupported. Branches under `land/` are reserved. Git LFS pointers remain
  pointers. Export requires valid Git ref names and trees.
- The CLI holds the history in memory. Each Git command can return up to 64 MiB.
  Server upload and field limits still apply.
- Import lands `main` under the server's normal policy. The default policy
  refuses parallel edits to the same path with `conflict`, even if Git resolved
  them. Keep the Git source until you verify the round trip.
- After an interrupted import, rerun the same command with the same branch names
  and tips on the same machine. Uploads can precede publication, and branches
  publish one at a time. Keep the retry data in
  `~/.config/thaddeus/git-imports/` until the command succeeds. It holds
  encrypted files and readable commit metadata. The CLI reuses the upload and
  removes the saved copy on success. If a tip changed, restore the original
  inputs or use a new repository. Import never resets an existing branch.
- A hard kill during staging can leave an incomplete copy in that same
  directory. Once all imports have stopped, you can remove the interrupted run's
  temporary directory named with 64 hex digits, a hyphen and a random suffix.
  Keep directories named with just 64 hex digits for retries.
- After an interrupted export, check the destination. If absent, rerun the
  command. A hard kill can leave a private `.thaddeus-git-*` sibling with
  plaintext. Remove only the interrupted run's directory after it stops. If the
  destination exists, verify it or pick another path.
- Missing arguments exit 2. Operational errors exit 1. With `--json`, read
  `error.code`. Examples include `wrong_owner`, `exists` for a changed branch or
  existing directory, and `rejected` for unsupported file types.

## Check a round trip

In an empty directory, make a branch whose author date predates its parent. The
merge combines a deletion and an executable binary. Use an unused Thaddeus name
on your test server.

```sh
set -eu
git init -q -b main source
(
  cd source
  git config user.name Ada
  git config user.email ada@example.org
  printf 'base\n' > readme
  git add readme
  git commit -qm start
  git checkout -qb topic/files
  printf '\000\377\001' > 'two words'
  chmod +x 'two words'
  git add 'two words'
  GIT_AUTHOR_DATE='2010-01-02T03:04:05+05:30' \
    git commit -qm binary --author='Bea <bea@example.org>'
  git checkout -q main
  git rm -q readme
  git commit -qm delete
  git merge -q --no-ff topic/files -m join
  git commit -q --allow-empty -m empty
)
thaddeus create acme/git
thaddeus git import acme/git source
thaddeus clone acme/git copy
test ! -e copy/readme
cmp 'source/two words' 'copy/two words'
thaddeus git export acme/git out.git
git -C out.git fsck --strict
git -C source show-ref --heads > original.refs
git -C out.git show-ref --heads > restored.refs
diff -u original.refs restored.refs
git -C out.git log --all --topo-order --format='%h %p %an <%ae> %aI %s'
```

Expect `imported 5 commits, 2 branches` and `exported 5 commits, 2 branches`.
The diff prints nothing. Identical commit IDs bind the author, committer, dates,
message, ordered parents and tree, including file bytes and modes. The log shows
two parents for `join` and Bea's original time zone for `binary`.
