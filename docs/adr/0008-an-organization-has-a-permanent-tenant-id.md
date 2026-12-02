# An organization has a permanent tenant ID

An organization's handle is the first part of every ThadHub address, and an
admin may want to change it. The handle also named the organization's tenant
object, its authority tenant, its data keys, its head records and its R2
objects. None of those can be renamed, so neither could the handle. Now every
organization has a tenant ID that never changes, and ThadHub names the tenant by
it everywhere. A rename updates the organization's row in Postgres, adds a
`retired_handle` row for the old handle, and deletes one when the organization
takes an old handle back. It never calls the tenant object.

A new tenant ID is `org-` and 36 lowercase hex characters from 18 random bytes.
At 40 characters it fits the authority's tenant pattern, which allows 63, and it
is longer than any handle, which allows 39. So a new ID never equals a handle or
the ID of an older organization. An organization created before tenant IDs keeps
its handle as its ID, because its tenant object, data keys, credentials and head
records already carry that name. No stored data moves.

The columns `member.org`, `repository.org` and `session_credential.org` keep
their names and now hold the tenant ID. The deploy migrates the database a few
minutes before the new Worker goes live, and the old Worker keeps reading in
that window because every existing ID equals its handle. Creating an
organization fails until the new Worker is live.

A handle an organization gives up stays with it for good. The organization may
take it back, and no other organization may claim it. Releasing it would hand a
stranger the redirects and the trust that went with the name. Loosening this
later is a policy change, and tightening it later would not undo a takeover.

Nothing shows a person a tenant ID. The CLI and the pages show handles. The ID
is not a secret, but nobody needs to type it, and every place that showed it
would have to keep working. An older organization's ID is a handle it once had,
so after a rename its ID would tell a stranger the old handle.

Some refusals from a tenant object name a tenant, and the hub passes them on. In
each one it shows an organization's handle where the tenant object named that
organization's tenant, and "another organization" for any other tenant,
including one the caller sent. On the web routes, the organizations it names
this way are the reader's. On the signed machine routes, it is the organization
in the address. The hub knows every refusal that names a tenant and rewrites
only the tenant in it. In a message it does not know, it rewrites only tenant
IDs of the `org-` form. It never searches a message for an older organization's
ID as a word, because that ID can be a word such as `key`, which also appears
inside a DID.

The issue route still lets a caller test a guess. The hub passes an issue
request to the tenant object before anyone has proved a key, and the tenant
object refuses a wrong tenant name with `wrong_tenant` before it checks anything
else. A request that names the right tenant gets a different refusal. An `org-`
ID holds 144 random bits, so nobody guesses one. A renamed older organization's
ID is its old handle, so a caller who already suspects that handle can confirm
it. The same route answers 426 to a request that names the handle of a new or
renamed organization, and 404 for a handle no organization has, as it did before
tenant IDs. To close this, the hub would check the issue proof and the key's
membership itself and answer the shared 404 otherwise, as resolve and prepare
do. This change does not do that.

ThadHub sends a signed-in member who reads under an old handle to the same
address under the new one, with a 308 and `cache-control: private, no-store`.
Everyone else gets the answer for a handle that never existed. A redirect tells
its reader that the organization exists and what it is called now, and the
shared 404 must not tell anyone that. A write under an old handle gets the
shared 404, from a member too.

The CLI learns the tenant ID from a signed `POST /api/trusted/:org/resolve`,
which answers `{ tenant, handle }` to a linked key whose user is a member.
Prepare could not carry the ID, because status and rollback never call it.
Resolve follows an old handle for a member, and the CLI prints
`<typed> is now <handle>`. The other signed routes take only the current handle.
A migration that is running when the handle changes fails at its next step and
has to be started again, and the new run resolves the handle afresh.

A CLI from before tenant IDs signs the handle as the tenant. Where the ID is not
the handle, prepare and issue answer `426 update_cli`. Without that, the tenant
object would answer `wrong_tenant`, which tells the user nothing. Where the ID
is the handle, as for an older organization never renamed, prepare and issue
accept that CLI's requests as before.

Every try to create an organization draws a fresh ID, so a retry never meets the
tenant object of the try before it, and `createOrg` no longer recovers from
`tenant_exists`. If the answer to a create is lost on its way back, the tenant
object it made stays behind. It holds the creator's first policy, and nothing
points at it. That costs a few bytes.
