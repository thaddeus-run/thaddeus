# @thaddeus.run/trust

How **Thaddeus** shows a signed record. The CLI and ThadHub both import this
package, so a record reads the same in a terminal and on a page. Neither one
writes "verified" in its own words.

## States

| State          | Mark             | Meaning                                                                                             |
| -------------- | ---------------- | --------------------------------------------------------------------------------------------------- |
| `verified`     | `[verified]`     | The signature checks out against the record it signs.                                               |
| `attributed`   | `[attributed]`   | A service recorded who asked for this and signed that record itself. The person named did not sign. |
| `stale`        | `[stale]`        | The signature checked out against a copy that may be out of date.                                   |
| `revoked`      | `[revoked]`      | The signature checks out, but the key or grant behind it has been revoked.                          |
| `unverified`   | `[unverified]`   | The signature does not check out.                                                                   |
| `unverifiable` | `[unverifiable]` | Nobody could check the signature here. The key, the record or the check was missing.                |
| `omitted`      | `[omitted]`      | The record was left out of what the reader can see, so whether it would verify is unknown.          |

Only `verified` is trusted. Every other state comes with a caution, a sentence
that a surface shows next to the record's content. `attributed` exists because
of [ADR 0006](../../docs/adr/0006-the-service-records-actors-may-sign.md) and
[ADR 0007](../../docs/adr/0007-thadhub-holds-the-key-behind-a-web-session.md).
When ThadHub records a version for a web session, the record names the user's
web key under `requestedBy` and carries no signature by that user. A surface
marks the requester `[attributed]` and never lists them under "signed by".

## What a surface shows

A `Verification` names the state, the kind of record, its id, the signer and the
verifier, the one who ran the check. `present(v)` turns it into what a surface
shows:

- the mark, the meaning and the caution of its state;
- the signer;
- who checked it;
- the evidence, meaning what the signature covers, and the record's id;
- what the reader still has to trust once the check has passed. For an
  operation, that is "the key belongs to who it is named for". For a check
  ThadHub ran, it is that the page leaves the signatures out, so the browser
  cannot repeat it.

A `verified`, `stale`, `revoked` or `attributed` verification has to name its
signer and who checked it, and an `unverified` one who ran the failed check. If
it does not, or if its state or record kind is one this version does not know,
such as a state read from an older server's JSON, `present` shows it as
`unverifiable` and sets `downgraded`. This guard checks only that a signer and a
checker are named. It cannot tell whether the check ran: a page that calls a
record `verified` must have checked it, and a reviewer has to see that it did.

The CLI prints `trustMark(state)`, and its `--json` output uses the state names
as `status`. ThadHub renders `present(v)` in `ee/hub/src/components/trust.tsx`.
