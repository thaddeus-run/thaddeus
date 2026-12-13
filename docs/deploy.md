# Deploying a Thaddeus server

`thaddeus serve` is normally an untrusted HTTP remote: it verifies signed
repository data and serves ciphertext without repository decryption keys. It is
a stateful, single-node process whose durable `FileBackend` must live on a
persistent volume. Production reputation signing is a separate AWS KMS role;
private signing key bytes never live on that volume.

Timed reveal is the deliberate content-key exception. It temporarily handles a
deliberately publishable content key using the world-known public identity seed,
so the selected host is trusted as embargo custodian until release.

> **Pre-alpha.** Run one server process against each backend. The durable rate
> limiter and replay protection serialize correctly within this supported
> single-server boundary; distributed coordination remains deferred.

## What it needs

- A container running the compiled `thaddeus` binary from the
  [Dockerfile](../Dockerfile).
- A persistent volume mounted at `/data` for the durable substrate only.
- One HTTP port. The deployment platform terminates TLS at its edge.
- For production attestation, an AWS KMS customer-managed Ed25519 signing key
  and short-lived workload identity authorized to use that exact key.

## Container configuration

| Variable                                | Default    | Meaning                                                |
| --------------------------------------- | ---------- | ------------------------------------------------------ |
| `PORT`                                  | `4000`     | listen port                                            |
| `THADDEUS_DATA`                         | `/data`    | durable substrate directory                            |
| `THADDEUS_ATTESTATION_AWS_KMS_KEY_ARN`  | —          | exact production KMS key ARN                           |
| `THADDEUS_ATTESTATION_RATE_LIMIT`       | `20`       | per-subject rolling-hour issuance cap (`0..20`)        |
| `THADDEUS_MIN_MERGES`                   | —          | gate land on unique trusted merge events per author    |
| `THADDEUS_TRUST_HOSTS`                  | —          | comma-separated exact foreign attester DID allowlist   |
| `THADDEUS_MAX_REQUEST_BODY_BYTES`       | `16777216` | inclusive request-body limit                           |
| `THADDEUS_MAX_REPUTATION_ARCHIVE_BYTES` | `4194304`  | nested reputation archive byte limit                   |
| `THADDEUS_MAX_REPUTATION_CONTRIBUTIONS` | `4096`     | raw contribution count limit                           |
| `THADDEUS_MAX_FIELD_BYTES`              | `16384`    | logical UTF-8 text-field byte limit                    |
| `THADDEUS_DEFAULT_PAGE_SIZE`            | `100`      | default collection page item count                     |
| `THADDEUS_MAX_PAGE_SIZE`                | `1000`     | largest accepted collection page item count            |
| `THADDEUS_MAX_PAGE_RESPONSE_BYTES`      | `16777216` | encoded JSON page byte limit                           |
| `THADDEUS_PAGINATION_CURSOR_CAPACITY`   | `1000`     | maximum live process-local cursor sessions             |
| `THADDEUS_PAGINATION_CURSOR_TTL_MS`     | `300000`   | sliding cursor idle expiry                             |
| `THADDEUS_REPLAY_NONCE_CAPACITY`        | `100000`   | maximum live durable replay nonces (maximum `1000000`) |
| `THADDEUS_REQUEST_SKEW_MS`              | `300000`   | accepted signed timestamp skew (maximum `300000`)      |

The entrypoint does not run `thaddeus identity init`, interpret `THADDEUS_HOST`
or `THADDEUS_HOME`, or create an identity beneath `/data`. The active KMS DID is
trusted automatically. Previous/foreign DIDs count only while explicitly listed
in `THADDEUS_TRUST_HOSTS`; there is no recursive web of trust.

## Run locally

A non-attesting container needs only its data volume:

```sh
docker build -t thaddeus .
docker run --rm -p 4000:4000 -v thaddeus_data:/data thaddeus
curl http://localhost:4000/repos
curl http://localhost:4000/metrics
```

For development-only local attestation, use the CLI outside the production
container. This loads the private seed from the normal CLI home and warns:

```sh
thaddeus identity init
thaddeus serve --host --data ./thaddeus-data --attestation-rate-limit 20
```

Never use `--host` as an automatic fallback when KMS is unavailable.

## Input and pagination limits

Logical repository, view, release, policy, delegation, operation, capability,
provenance, veto, symbol-operation, head, and contribution text is limited by
UTF-8 bytes after decoding. Ciphertext, signatures, nonces, wrapped keys, and
byte arrays are excluded. Reputation archives are checked before inner JSON
parsing, and raw contribution counts before proof verification.

Every HTTP collection returns `nextCursor`. Cursors are opaque, rotating,
one-use, route/selector/signer bound where applicable, process-local, and
invalid after restart. Stable limit codes are `archive_too_large`,
`contribution_limit_exceeded`, and `field_too_large`. Pagination uses
`invalid_pagination`, `pagination_cursor_invalid`,
`pagination_snapshot_changed`, `pagination_capacity_exceeded`, and
`page_item_too_large`.

All numeric settings must be positive safe integers. Archive bytes may not
exceed request-body or page-response bytes; field bytes may not exceed archive
bytes; and the default page size may not exceed the maximum page size. Invalid
configuration prevents the listener from opening.

## Fly.io and AWS KMS

The checked-in [`fly.toml`](../fly.toml) targets the existing Amsterdam `ams`
deployment and `/data` volume. Its closest current AWS region is `eu-west-1`,
which is the required KMS region for this deployment.

### Memory and health checks

ams1 runs on a 2 GB machine. A repository the server opens holds all its
encrypted objects in memory. The server keeps opened repositories up to an
estimated `THADDEUS_REPO_CACHE_BYTES` (default 256 MiB), closing the least
recently used first. The repository opened last, and any that a request or a
live pull cursor is using, stay open beyond it. Serving a pull costs much more
than the repository itself while it runs
([#307](https://github.com/thaddeus-run/thaddeus/issues/307)).

`fly logs -a thaddeus` shows a `repo cache:` line for each repository the server
opens or closes, with its size, the cache total and the process's resident
memory. Read those first when memory looks wrong.

Fly's HTTP check on `/repos` only takes the machine out of routing while it
fails. Fly never restarts a machine for a failing check, so a server that hangs
without exiting stays unreachable until you run
`fly machine restart -a thaddeus`. A process that exits, including one killed
for running out of memory, is restarted by Fly.

### How ams1 deploys

The hosted server, ams1 (Fly app `thaddeus`, <https://ams1.thaddeus.run>),
deploys from alpha release tags. Pushing a `v*` tag runs
[`release.yml`](../.github/workflows/release.yml). Once the GitHub release is
published, its `deploy` job ("Deploy ams1") checks out the commit the release
was built from and checks the Fly token with `flyctl status`. It then runs
`flyctl deploy --remote-only --app thaddeus`. Fly's GitHub auto-deploy is off,
so a push to `main` deploys nothing.

`FLY_API_TOKEN`, a Fly deploy token for the `thaddeus` app, lives in the GitHub
environment `production`, which only `v*` tags may deploy to. A dispatched
release runs on a branch such as `main`, which the environment would refuse, so
the job runs for tag pushes only. Nightlies and dry runs never deploy.

The job ends with a smoke check, "Wait for ams1 to report the release version".
It polls `https://ams1.thaddeus.run/version` every 10 seconds for up to three
minutes until `version` equals the release version. If it never does, the job
fails and prints the last response.

A release run only moves ams1 forward. Before deploying, the job reads
`/version`. If ams1 already reports a newer version, the job skips the deploy
and the smoke check and still succeeds, so re-running an older tag's workflow
cannot roll ams1 back over its `/data` state. The same version deploys again. A
404, or a successful answer without a semver `version`, means a server older
than the endpoint, and that deploys too. If `/version` cannot be read at all (a
connection error, a timeout, a 5xx or any other status), the job fails rather
than deploy blind over what may be a newer server. Re-run the job, or deploy by
hand as below.

To deploy by hand, run `fly deploy` from a checkout of the tag. Use this for a
dispatched release, after a failed deploy job, or for a deliberate rollback to
an older tag, which only a manual deploy can do:

```sh
git switch --detach v0.1.11-alpha
fly deploy --remote-only --app thaddeus
curl https://ams1.thaddeus.run/version
```

### Provision the signing key

Create a customer-managed `ECC_NIST_EDWARDS25519` `SIGN_VERIFY` key in
`eu-west-1`, then point an alias at the returned exact key ARN:

```sh
aws kms create-key \
  --region eu-west-1 \
  --origin AWS_KMS \
  --key-usage SIGN_VERIFY \
  --key-spec ECC_NIST_EDWARDS25519 \
  --description 'Thaddeus reputation attester v1'

aws kms create-alias \
  --region eu-west-1 \
  --alias-name alias/thaddeus-reputation-attester-v1 \
  --target-key-id '<exact-key-arn>'
```

Keep key administration, disablement, and deletion permissions in a separate
administrative role. The workload role needs only the following statements, with
the exact ARN substituted:

```json
[
  {
    "Effect": "Allow",
    "Action": ["kms:DescribeKey", "kms:GetPublicKey"],
    "Resource": "arn:aws:kms:eu-west-1:ACCOUNT:key/KEY_ID"
  },
  {
    "Effect": "Allow",
    "Action": "kms:Sign",
    "Resource": "arn:aws:kms:eu-west-1:ACCOUNT:key/KEY_ID",
    "Condition": {
      "StringEquals": {
        "kms:SigningAlgorithm": "ED25519_SHA_512"
      }
    }
  }
]
```

Create the Fly OIDC provider and an IAM workload role by following
[Fly workload identity](https://fly.io/docs/security/openid-connect/). Restrict
the trust policy claims to the exact Fly organization and the `thaddeus` app; do
not grant another app or organization access. Do not create long-lived AWS
access keys.

Configure the role and exact key ARN as deploy-specific secrets, then deploy
from a checkout of the current release tag, as in
[How ams1 deploys](#how-ams1-deploys):

```sh
fly secrets set \
  AWS_ROLE_ARN='arn:aws:iam::ACCOUNT:role/ROLE' \
  THADDEUS_ATTESTATION_AWS_KMS_KEY_ARN='arn:aws:kms:eu-west-1:ACCOUNT:key/KEY_ID'

git switch --detach v0.1.11-alpha
fly deploy --remote-only --app thaddeus
```

The AWS SDK consumes Fly's short-lived web-identity token. Startup calls
`DescribeKey` and `GetPublicKey`, validates the custody/usage/algorithm, derives
the host DID, and performs all of this before binding the HTTP port. Invalid
metadata, credentials, or initial KMS access therefore prevents startup.

Use `fly launch --copy-config --no-deploy` only when creating a new app. A bare
`fly launch` can replace the checked-in internal port with `8080`; this image
listens on `4000`. The existing deployment should retain one machine and the
existing `data` volume in `ams`.

### Cut over an existing volume-seed attester

1. Record the old DID from `/data/.home/.config/thaddeus/identity.json` without
   copying or logging the seed.
2. Preserve every existing foreign trust entry and add that old public DID to
   `THADDEUS_TRUST_HOSTS`.
3. Deploy the KMS configuration and record the startup-reported KMS DID.
4. Verify a delegated merge receives one new-host proof and that an imported
   old-host proof still counts. Multiple proofs for the same event must still
   count once.
5. Remove `/data/.home/.config/thaddeus/identity.json`, confirm a restart does
   not recreate it, and delete or expire volume snapshots/backups containing the
   old seed.
6. Retain only the old public DID in the trust list. Private-seed rollback is
   intentionally unavailable after cleanup.

## Reputation security model

Attestation trust is an exact DID allowlist. Valid unlisted proofs remain
auditable but cannot satisfy a gate. Trusted proofs are deduplicated by
`(subject, repo, kind, ref)`, so a new timestamp or a second trusted signature
does not multiply reputation. A repository owner cannot earn merge reputation
from operations authored into their own repository. Merge and release issuance
share a durable cap of 20 successful proofs per subject in the preceding hour.

This prevents straightforward replay and owner farming, not collusion by an
allowed host or the creation of Sybil identities. The current contribution proof
does not independently reconstruct historical repository ownership; consumers
trust allowed hosts to have enforced the policy when issuing proofs.

The KMS-backed process holds no private signing key bytes, but its short-lived
IAM authorization can request signatures and must be protected and monitored.
Ordinary content hosting holds no repository decryption keys. Development-only
`--host` does load a private signing seed. Timed reveal uses the world-known
public seed as described above.

## Rotation and recovery

AWS KMS asymmetric keys require
[manual rotation](https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys-manually.html):

1. Create and validate a new Ed25519 KMS key.
2. Ensure the outgoing DID is in the explicit trust list.
3. Temporarily grant the workload role access to both exact keys.
4. Change `THADDEUS_ATTESTATION_AWS_KMS_KEY_ARN` and deploy.
5. Verify the new DID signs and that old/new proofs for one event count once.
6. Remove the old key's `Sign` permission, then disable or schedule deletion
   after the rollback window.
7. Keep the outgoing DID trusted for as long as its historical proofs should
   count.

If KMS is unreachable at startup, fix access or configure a replacement key;
never start an unidentified or volume-seed fallback attester. If KMS fails at
runtime, land and release remain available but responses and metrics report
`signer_unavailable`. Limiter storage failures likewise report
`limiter_unavailable` and issue no proof. Recover access to the existing key or
switch to a replacement while explicitly trusting the outgoing DID.

Alert on signer/limiter unavailability and unexpected KMS administrative
CloudTrail events. The metrics intentionally contain no subjects, repository
names, refs, signatures, credentials, or KMS ARNs.

See the AWS documentation for
[Ed25519 key specifications](https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html),
the
[Sign API](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html),
and the
[KMS key-store model](https://docs.aws.amazon.com/kms/latest/developerguide/key-store-overview.html).

## Other platforms

Railway or a plain VPS can run a non-attesting server with `/data` persisted.
Production attestation additionally requires a short-lived AWS credential
provider capable of assuming the narrowly scoped KMS role; do not inject static
access keys. Put a TLS-terminating proxy such as Caddy in front of a VPS.

## Backups

Snapshot `/data` using the platform's volume tooling. It contains the durable
substrate, replay records, rate-limit reservations, and attestation outbox—not a
production signing key. During the legacy cutover, expire every backup that
still contains `/data/.home/.config/thaddeus/identity.json`.

`THADDEUS_S3=s3://bucket/prefix` keeps the store in an S3-compatible bucket
instead of `/data`; [s3-backend.md](s3-backend.md) covers the flags, moving data
with `thaddeus store-copy`, backups and recovery.
[backend-recovery.md](backend-recovery.md) has the backup, restore, migration
and rollback runbooks for both, with `thaddeus store-inventory` and
`thaddeus store-verify` to check each copy. Either way the server is
single-node: run one server per data directory or bucket prefix. `serve` refuses
to start beside another running server on the same store, and a server that
another one takes the store over from exits 1 ([node-guard.md](node-guard.md)).
It cannot see a second server on a separate store: each Fly machine mounts its
own volume, so keep one machine. Distributed coordination between servers
remains deferred.
