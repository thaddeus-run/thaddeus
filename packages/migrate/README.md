# @thaddeus.run/migrate

Moves a repository from the keyless Thaddeus server into trusted-service
storage, as the
[architecture contract](../../docs/agent-first-architecture.md#8-migration-contract-for-existing-encrypted-repositories)
requires. The repository owner authorizes each migration, the owner's own client
decrypts the content, and the service checks everything it receives against the
signatures already on the source.

- `Source.read` clones every signed view through `@thaddeus.run/client`, which
  verifies the owner-signed head chains and the exact operation closure.
  `source.consent` signs the owner's consent: the service, the target tenant and
  repository, the exact source history with the revision at every version, and
  an expiry. No key leaves the owner's machine.
- `Migrator.begin` refuses unless the consent is signed by the DID that signs
  the source's head chains, names this service and target, and is current, and
  unless the caller's credential belongs to that same owner. It checks every
  original record, then stores each one unchanged.
- `transfer` sends one decrypted file at a time. `Migrator.put` seals a file
  only if its bytes hash to the content id the owner's signed operations name,
  at a path a migrated version holds. `missing` lists what is left, so an import
  interrupted at any point resumes where it stopped.
- `Migrator.verify` reloads the stored evidence, checks it again, opens every
  sealed file through key custody and rebuilds the revision of every version. It
  must match the revisions the owner signed.
- `Migrator.cutover` refuses if the source has moved since the consent, then
  writes each source version as a service head record at the same version. A
  cutover that stopped halfway continues from its last record.
- `Migrator.rollback` withdraws the trusted copy while no service history goes
  past what was migrated. The keyless source was never changed.
- `Migrator.export` writes a deterministic archive of the consent, the original
  records and the files. `verifyArchive` checks it with nothing else at hand,
  and `restoreArchive` writes the original records back into a keyless
  repository store that the owner reads with its own keys.
- After cutover, `Migrator.tree` and `Migrator.read` serve a view's current
  head. `versions` lists every version of a view, oldest first, with its
  revision and the time the service recorded it. Versions use the same numbers
  as the source's head chain, so version 0 is the empty tree a new repository
  starts with. `treeAt` and `readAt` read any of those versions, including files
  a later version deleted. `changes` lists the paths one version changed against
  the one before, with the content id on each side (`null` where the file is
  absent). All four need a `read` authorization, refuse a rolled-back repository
  with `wrong_state` and a version the view does not have with
  `not_in_evidence`. A path the authorization does not cover is left out, and
  `changes` counts the changed paths it left out in `hidden`.
- `MigratorOptions.contentCache` takes an object cache, normally an
  `ObjectCache` from `@thaddeus.run/cache` over the same backend with
  `verifyTrustedObject` as its verifier. Those served reads then take sealed
  content and revisions from it, after the authorization check and before key
  custody opens them; a cached record that does not open is evicted and read
  again from the backend. `verify`, `export` and the other steps that prove what
  the backend holds never use it.

`transfer` needs the `Migrator` and the owner's `Authorization` in the same
process. A client that talks to a hosted service over HTTP has neither, so it
implements `MigrationTarget` instead: the receiving service's DID, `missing()`
and `put(file)`. `transferTo(source, owner, target, consent)` runs the same loop
against any target, and `boundTarget(migrator, authorization)` is the in-process
target `transfer` uses. Like `transfer`, it checks the consent names the owner
and `target.service` before it asks the target anything, and a rerun after an
interruption sends only what `missing()` still reports.

```ts
import { Client } from '@thaddeus.run/client';
import { Migrator, Source, transfer } from '@thaddeus.run/migrate';

// On the owner's machine.
const source = await Source.read(new Client(url, owner), 'acme/web', {
  server: url,
});
const consent = source.consent(owner, {
  service: authority.did,
  tenant: 'acme',
  repo: 'web',
});

// Each step takes an authorization from the service's Authority for the
// owner: edit to import, read to verify, integrate to cut over.
const migrator = new Migrator({ authority, custody, backend });
await migrator.begin(edit, consent, source.evidence);
await transfer(source, owner, migrator, edit, consent);
const report = await migrator.verify(read);
await migrator.cutover(integrate, await source.latest());
```

The trusted-service format, `thaddeus.trusted-repo.v1`, keeps sealed content and
revisions under `trusted/`, and the consent, evidence and an append-only state
log under `migrate/`. Service head records stay where `@thaddeus.run/authority`
writes them. A reader refuses a record whose format version it does not know.

There are no HTTP routes. The hosted product puts these steps behind its own
API. A host must check `status` before serving a migrated repository, because a
rollback leaves the service head records in place as part of the audit trail.
The
[design](../../docs/superpowers/specs/2026-11-06-tha-151-repository-migration-design.md)
holds the full contract and its limits.

## Move a repository between local trusted hosts

Use `thaddeus portable` for a repository already cut over with `Migrator`. Stop
both hosts first. Run the commands on a trusted machine with local access to
each host's directory. It contains a `FileBackend` under `state/`, a 32-byte
signing seed in `service.key`, and a separate 32-byte local root key in
`root.key`. This layout uses the development key provider. It does not connect
to ThadHub or to a keyless `thaddeus serve` data directory.

1. As the destination administrator, grant the original owner's DID access to
   the same tenant and repository on B. Provisioning an empty directory creates
   fresh service and root keys. The first caller for a new tenant becomes its
   administrator. Later grants require the administrator's signature. The
   command prints B's service DID.

   ```sh
   thaddeus portable provision acme/web --host B --owner "$OWNER"
   ```

2. Check both service DIDs with the operators. As the original owner, export to
   B's DID, then import with A's DID. Move only the archive. Use the owner's
   existing CLI identity for both commands. The destination checks the owner's
   read, edit and integrate grants over the whole repository.

   ```sh
   thaddeus portable export acme/web --host A --to "$B_DID" --out web.move
   thaddeus portable import acme/web --host B --from "$A_DID" --in web.move
   thaddeus portable verify acme/web --host B --from "$A_DID"
   ```

3. Compare the fingerprints printed by all three commands. Verification reads
   B's stored files, signed records and revisions again without the archive. If
   a transfer stops, repeat the import with the same archive. The owner's
   consent lasts 24 hours. To abandon a partial import or withdraw a completed
   one, run `thaddeus portable rollback acme/web --host B --yes`. Rollback
   refuses if B has new workspaces or later history. It removes the served
   content and retains the signed records and audit trail. A stays intact. After
   rollback, export a fresh archive. It must include B's retained history in
   every view.

Export and import load the entire archive into memory. Only the named service
can open the archive. It includes the original migration, all trusted views and
their history, repository approvals and checks, and named checkpoints, including
their unlanded file versions. Export requires full read access to each
checkpoint's workspace. It omits live workspace sessions and autosaves without a
checkpoint.

The signed transfer receipt keeps the source service's heads, checkpoint
records, current repository grants and landing rules, and audit events tagged
with this repository. It travels with later exports. Checkpoints remain
historical snapshots. Recreate workspaces, member and agent grants, shares,
landing rules and vetoes on B. Tenant administrators, credentials, private keys
and permissions do not transfer. B signs its own head chain. The source's actor
signatures still cover only the original records. An actor named in a service
record did not necessarily sign it.
