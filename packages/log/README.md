# @thaddeus.run/log

The operation log for **Thaddeus** — Pillar 03.

Signed, CRDT-ordered `Op` records on a DAG. The log is the source of truth; file
snapshots are a derived projection (`materialize()`). Branches dissolve into
zero-copy named views. An embargoed op publishes only an opaque ordering token
to the public mirror; its metadata releases at a chosen time T via the
`@thaddeus.run/store` membrane.

## Signed shared heads

`HeadRecord` is the portable authority for a shared view. It binds repository,
view, monotonic version, previous record ID, sorted operation heads, and owner
in a fixed canonical tuple. Its ID is BLAKE3 and its Ed25519 signature is
verified through the owner's `did:key`.

`verifyHeadChain` rejects rollback, forks, gaps, broken links, owner/scope
changes, and dropped prior heads. `verifyHeadSnapshot` additionally requires a
pull's operations to be exactly the signed heads' reachable closure—no missing
head or ancestor, forgery, duplicate, or unrelated extra operation.

`HeadStore` durably retains every owner-authored version under
`head/<view>/<version>`. It has no unsigned current pointer: `current()` is the
last record in a completely valid contiguous chain, and load/import fail closed
on corruption or conflict.

When a delegated land expires with a head write still in flight, recovery can
conditionally reserve the next empty slot with a fence. The fence names the
verified parent and leaves `current()` unchanged. The old write loses its
conditional create. A newly authorized successor can replace the fence.

> **Status: spike.** In-memory and durable backends are single-process. Content
> merge and convergence over sealed metadata remain deferred.

## Signed served heads

An owner authorizes a head. A service receipt records which authorized head the
service offered for a repository and view, and when. A reader can keep that
receipt outside the service and give it to another reader as a checkpoint.

Enable receipts with `thaddeus serve --sign-served-heads` and the existing
`--attestation-aws-kms-key-arn` option. Use `--host` only with a separate
development identity on a local server. An embedder can pass a dedicated
`servedHeadSigner` with a public DID and a signing function to `createServer`.
The backend must support atomic create. Only the signed public record goes into
the log. No reader supplies signing keys or chooses a head to sign.

- `GET /repos/:repo/pull?view=:view` returns the current `servedHead`.
- `GET /repos/:repo/views` returns a `servedHeads` map alongside `views`.
- `GET /repos/:repo/views/:view` returns the current `servedHead` and the
  `servedHeads` observed for the owner versions in that page's `chain`. Collect
  both arrays in order through `nextCursor: null`. Restart the read if the
  snapshot changes. Check that the response head and receipt agree with the
  verified tip.

Repeated reads reuse the first receipt for a distinct head. Sequence numbers
start at zero. Owner versions can skip ahead when a view changes between reads
or the operator enables signing on an existing repository. The UTC time records
when the service prepared the observation. It cannot prove delivery or clock
accuracy. The service commits receipts before sending a page. A lost response
can leave a receipt in history. If the signer or log is unavailable for a new
observation the read fails with HTTP 503. Each page has an eight-second signing
deadline. The cursor lifetime starts when the page is ready. Servers without
signing omit the fields. Treat missing evidence as unverified.

### Portable format and verification

Each entry is a JSON object with the nine variable fields below and `sig`, a
lowercase hex Ed25519 signature. Sign the UTF-8 bytes of the compact JSON tuple
in this exact order, using ECMAScript `JSON.stringify`.

```js
[
  'thaddeus.log.served-head.v1',
  repo,
  view,
  owner,
  signer,
  sequence,
  previous,
  version,
  head,
  at,
];
```

`owner` and `signer` are Ed25519 DIDs. `head` is the owner record ID at
`version`. `previous` is null at sequence zero and otherwise the lowercase hex
BLAKE3 digest of the preceding tuple. Both counters are nonnegative safe
integers. `at` is UTC with milliseconds, as in `2026-10-19T13:00:00.000Z`.

Pin the owner and service DIDs through a trusted channel. With the collected
arrays and an optional saved receipt, verify offline as follows.

```ts
import { ready } from '@thaddeus.run/identity';
import { decodeHeadRecord, verifyServedHeadLog } from '@thaddeus.run/log';

await ready();
const result = verifyServedHeadLog(servedHeads, {
  repo,
  view,
  owner,
  signer,
  chain: chain.map(decodeHeadRecord),
  checkpoint: savedReceipt,
});
```

- A decode failure or `ok: false` means verification failed. Keep the saved
  checkpoint. `rollback` means the log fell behind it or the owner version went
  backwards. `equivocation` means conflicting signed observations. Preserve both
  records as evidence. A bad signature, a changed key, a gap, a broken link or a
  head mismatch also prevents acceptance.
- On `ok: true`, compare `result.checkpoint.head` to the head you received and
  save `result.checkpoint` independently. `verifyServedHead` alone authenticates
  a single receipt without checking history. Use `verifyHeadSnapshot` separately
  to check the operations in a pull.

A first read without independent evidence establishes internal consistency only.
A service can keep readers on separate histories until they compare checkpoints.
A key change requires an explicit new trust decision. Repository deletion
removes its local audit history, so keep external copies.
