# Usage is counted where the bytes move

ThadHub counts an organization's storage inside its tenant object and its
transfer in a counting object per organization and per user. Postgres, where
every other product record lives, holds only a copy of each day's totals.

A usage limit has to be checked against a count that is right at the moment of a
write. Stored bytes change inside the tenant object, in the same synchronous
step that writes a row to its SQLite storage. A count kept in that same storage
changes in that step too, so an eviction or a restart can neither lose it nor
apply it twice. A counter in Postgres would be updated by a second write over
the network. It would lag behind the rows, a retried request would add to it
twice, and each stored record would cost a query on a cluster that had 2 of its
22 usable connections free on 2026-11-30.

Transfer is counted at the Worker, because only the Worker sees every request
under an organization and the size of each body. The counts live in `UsageMeter`
Durable Objects, one per organization and one per user, for the reason the
sign-in limit moved to `RateLimiter` objects: every isolate and location has to
count in one place, and that place must not be Postgres on every request. A
separate object keeps a request from queueing behind a long migration step in
the tenant object.

Postgres gets one row per organization, day and repository for storage, and one
per organization, day and member for transfer, written by each object's alarm. A
day's row is overwritten with the object's current value, so a lost or repeated
write cannot corrupt it. Pages that show today's numbers ask the objects.
Queries across organizations and anything drawn over time read Postgres, at most
a day behind.

## Consequences

- An operator cannot read an organization's current usage with SQL. The daily
  rows are the nearest thing, and the organization's usage page is exact.
- A signed-in request is counted in two objects, the organization's and the
  user's. If one of the two writes fails, the two differ by that request's
  bytes.
- The storage count covers rows in SQLite exactly. An R2 object that no row
  points at, left by a failed write or delete, is outside it until
  `hub:usage-check` reports it.
- Moving the counts to Postgres later means copying every object's totals out
  and changing what each limit check reads.
