# Working with other people and other keys

Every identity is a `did:key`. The repository owner's key signs what lands on a
shared branch. Everyone else uploads signed operations and waits for the owner
to land them. `thaddeus help <command>` has every flag named here.

## Share a repository

The server stores ciphertext only, so sharing means sharing keys. `grant` gives
write access and the read keys. `--paths` limits writes only. Every grant shares
the keys to everything the owner's copy can decrypt, history included, so a
delegate scoped to `src/**` can still read every other file. Run `thaddeus pull`
first, because `grant` shares only what your copy can decrypt.

Use one of these, not both in turn, for the same DID:

```sh
thaddeus grant <did>                           # writes anywhere
thaddeus grant <did> --paths 'src/**' --max-changes 50 --max-changes-per-hour 10
```

`thaddeus grants` lists the active grants.

The other person then runs `thaddeus clone <owner>/<repo>`. A clone made before
the grant holds ciphertext only, and `status` reports the unreadable files.

`--max-changes` counts landed operations over the grant's lifetime. Uploads that
never land and refused lands do not count.

## Push as a delegate

A delegate's push uploads and then stops. It prints
`owner signature required to publish; uploaded head IDs: <ids>` and exits 1.
That is the expected result, not a failure. `status` then shows the commits as
not published.

The owner lands the upload by running `thaddeus land`, under the owner's
identity, inside the delegate's working copy. After that, `thaddeus pull` brings
the change into every other copy.

The owner's land checks every uploaded operation against the grant. One
operation on a path outside `--paths` refuses the whole land with
`not landed: <path> is outside <did>'s delegated scope`. The in-scope work in
that copy is refused with it. Recover in a fresh clone: clone again, redo only
the in-scope edits, push, and ask the owner to land.

So, as a delegate, compare `status` with the grant's paths before every push.

## Run with your own key

The CLI keeps the identity, default server and hub link under
`$HOME/.config/thaddeus/`. There is no other setting for it. To sign as a
separate agent identity, give every `thaddeus` command its own `HOME`:

```sh
AGENT_HOME="$HOME/.thaddeus-agents/<name>"   # pick a stable path and reuse it
mkdir -p "$AGENT_HOME"
HOME="$AGENT_HOME" thaddeus identity init
HOME="$AGENT_HOME" thaddeus use <server>
HOME="$AGENT_HOME" thaddeus whoami           # give this DID to the owner to grant
```

Set this up only when the user asks for it. The user then runs `grant` for that
DID, and you prefix every later `thaddeus` command with `HOME="$AGENT_HOME"`.
Clone into a directory of your own. Pushes from it are delegate pushes, as
above.

## Review and veto

A reviewer can block an operation from landing, even one that passes every other
check.

```sh
thaddeus reviewer grant <did> --paths 'src/**'   # owner; gives veto authority only
thaddeus veto <op> -m "<reason>"                  # id prefix of an op in this working copy
thaddeus vetoes <op>
thaddeus veto withdraw <veto-id>
```

A reviewer grant gives no read keys and no write access. A land that includes a
vetoed operation fails with `not landed: N op(s) under a standing veto`. Never
work around a veto. Report it to the user with the reason `vetoes` prints. Run
`thaddeus reviewer list` first: it refreshes the local review history, and
without it `vetoes` can miss a veto lodged since the last sync.

`veto` resolves the id against operations in the working copy you run it in. An
uploaded operation that has not landed exists only in the delegate's copy, so
veto it from there. A fresh clone does not have it.

## Land policy

```sh
thaddeus policy                         # what applies now
thaddeus policy set --require-provenance --protect 'src/auth/**' --allow <did>
thaddeus policy clear                   # back to the default, conflicts only
```

`policy set` replaces the whole policy with the flags you pass. It prints the
old and the new policy. `--allow` is the complete list of who may change the
protected paths. Without `--allow` the owner is allowed; with it, the owner is
allowed only if their DID is in the comma-separated list. To add one gate, read
`thaddeus policy` first and pass every gate you want to keep. Ask the user
before you run `set` or `clear`.

## Revoke

`thaddeus revoke <did>` ends a grant for good, rotates the keys of everything
the owner can read, and stops fresh clones from getting them. It cannot take
back what that key already read. To grant access again, the person needs a new
identity. Give the user the command. Only they may run it in their own terminal.

## Also in `thaddeus help`

`release` and `releases` sign named releases. `reputation` shows and moves a
key's attested contribution record. Only the user runs `schedule-reveal` to set
a file's public release time or `reveal` to trigger a release that's due.
