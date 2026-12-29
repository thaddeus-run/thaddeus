# @thaddeus.run/client

The **Thaddeus** client SDK. A `Client` holds a self-owned `Identity` and speaks
the untrusted HTTP remote (`@thaddeus.run/server`): `createRepo`, `clone`,
`push`, `land`, `scheduleReveal`, and `reveal`. It signs every write, ingests
pulled ciphertext into a local durable repo, and never sends plaintext keys; all
wrapping and encryption is client-side. A scheduled reveal deliberately sends a
capability wrapped to the well-known public identity, making the chosen host the
trusted embargo custodian for that file until its start time.

Clone and pull verify a shared view's complete owner-signed `HeadRecord` chain
before accepting content. An existing local chain must be an exact prefix, and
the operation bundle must be exactly the signed head's reachable closure. The
verified chain is persisted before objects and operations, and the local view is
moved only from `head.heads`. Rollback, a conflicting history, wrong scope or
owner, withheld ancestry, forged operations, and injected extras fail closed.

`clone(..., { expectedOwner })` checks an owner DID learned out of band. Without
it, the first valid chain's owner is pinned on first use. `listViews` verifies
listed signed records without changing local trust; a pull imports and pins the
complete chain.

Shared view creation and landing require the pinned repository owner's
signature. Delegates may still `push` operations. An owner landing first
refreshes the current signed chain, signs its exact successor, and never retries
a stale conflict automatically. Policy denial retains only the verified current
chain.

Portable reputation uses `exportReputation(did)` to fetch a public, versioned
archive and `importReputation(archive)` to submit it in a request signed by the
archive subject. The destination verifies every contribution independently and
returns imported/duplicate/total counts.

Collection helpers drain bounded pages and retain complete-result behavior.
`listReposPage`, `listViewsPage`, `listReleasesPage`, `listGrantsPage`, and
`exportReputationPage` expose individual pages through `PageOptions`. Clone and
pull reassemble and verify all pages before writing any local state.

Every signed mutation carries a fresh random nonce covered by its signature, so
the server can reject an otherwise-valid request replayed during the timestamp
window.

> **Status: spike.** Online, full-set sync. Delegates can upload operations;
> shared-head authority is owner-only.

## Reviewers and vetoes

`grantReviewer`, `listReviewers`, and `revokeReviewer` manage review grants.
`listReviewers(name, expectedOwner)` verifies signatures against the caller's
pinned owner DID. These methods never create write delegations or distribute
content decryption keys.

`pushVetoes` submits to the review-only endpoint. Use `signScopedVeto` from
`@thaddeus.run/review` with the repository name and exact reviewer grant ID, or
`owner` for the repository owner. Inspect `accepted.veto` and `rejected` before
reporting a successful submission. `withdrawVeto` sends a signed withdrawal.

`reviewHistory` collects signed history and current server labels;
`reviewHistoryPage` returns an individual bounded page. Clone and pull return a
`reviews: ReviewLog` alongside `vetoes: VetoLog` and persist the signed
lifecycle evidence locally. Use `reviews.status(veto, op)` to distinguish active
authority from signature validity. Offline state may be stale until the next
sync.

## Verify repository history

`Client.verifyRepository(name, { checkpoints, trustedHosts })` fetches all
published views afresh, without a checkout. The CLI uses the same report.

```sh
thaddeus verify acme/web --server "$SERVER" --checkpoint main.json --json
```

Supply a [served-head receipt](../log/README.md#signed-served-heads) as a JSON
object for each view. Repeat `--checkpoint` for more views. Get receipts from a
trusted witness or keep them outside the server after independently checking the
owner and service DIDs. Each receipt pins both keys. Its service signer is also
trusted for contribution attestations. Use `--trust-host DID` for each
additional attester you trust.

The report lists the views compared, current receipts in `checkpoints`, and
counts of checked records. The CLI exits 0 for `verified`. On an integrity
finding it exits 1 and puts the report in `error.details` with one of these
codes.

| Code                        | Meaning                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `bad_signature`             | A signature failed verification.                                                                 |
| `inconsistent_binding`      | Records disagree about an identity, object, operation, tag or history, or a record is malformed. |
| `rollback`                  | The server returned history older than a trusted receipt.                                        |
| `known_checkpoint_omission` | A witnessed view or receipt is missing or conflicts with the served history.                     |
| `unverifiable_host`         | A view lacks independent evidence or a signing host is untrusted.                                |

Keep the prior checkpoint on failure. Counts can be partial. A first read with
no checkpoints still checks internal consistency. Cloning twice from the same
host cannot reveal a commit it never showed anyone. Receipts cover heads, not
the completeness of ancillary collections or the plaintext of encrypted files.

Verification uses the public pull, view and veto history pages. On the grants
and releases routes, `?verify=1` returns the stored key and encoded record,
including revoked delegations and damaged releases that normal lists skip.
`GET /repos/:name/contributions` returns paged dual-signed records across
subjects issued for this repository. Imported reputation archives may name
another repository on another host and stay in the subject's profile. The reader
checks both signatures and matches the subject to the operation author, release
signer or veto reviewer.

A veto can block an uploaded operation before publication. The report lists such
operation IDs in `unresolvedVetoTargets`. The verifier checks the veto signature
and reviewer authority, but can check the target and path scope only once a
published view contains the operation.
