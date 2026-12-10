# One server per store

THA-69 makes `thaddeus serve` refuse to run beside another server on the same
store. This document is the contract. `guardNode` in
`packages/server/src/node-guard.ts` implements it, and
[tha-69-verification.md](tha-69-verification.md) records what was observed.

## Why

The keyless server is single-node. It orders each repository's writes with a
lock in its own process (`withRepoLock` in `packages/server/src/server.ts`),
keeps repositories in a per-process cache, and writes a view's heads with a
plain `put`. Two servers on one data directory or one bucket prefix would each
take their own lock, read the same heads, and overwrite each other's view
updates. Nothing reports an error, and an operation drops out of the view.

A backend with shared conditional writes, such as `S3Backend`, does not change
this. The server never calls `putIf` on a view, so any second server on a store
is unsafe, whatever the backend. THA-68 was once meant to change that. Under the
October 16 redesign it was rewritten for the trusted service instead, which can
now run several processes over one `shared` backend
([THA-68 design](superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md));
the keyless server cannot.

Before this change, [s3-backend.md](s3-backend.md#one-server-per-prefix) asked
the operator to run one server per prefix and said nothing detects a second one.
Scaling a deployment to two replicas over a shared volume or one bucket prefix
was enough to corrupt it silently.

## The rule

`topologyVerdict(serverOrdering, backend)` decides whether more than one server
may share a store. Both of these must reach every node:

| Server write ordering | Backend conditional writes | More than one server |
| --------------------- | -------------------------- | -------------------- |
| `process`             | any                        | refused              |
| `shared`              | none                       | refused              |
| `shared`              | `process`                  | refused              |
| `shared`              | `shared`                   | allowed              |

`SERVER_WRITE_ORDERING` is `process`, so every second server is refused. If the
server's writes are ever made conditional, the constant becomes `shared`, and
from then on the backend decides: `S3Backend` and ThadHub's `DurableBackend`
allow more nodes, `FileBackend` and `MemoryBackend` do not. No item in the build
queue does that now.

The rule needs a way to know that a second server exists. Asking the operator to
declare the node count would not stop the accident this guards against, so the
servers find each other through the store.

## Node records

Each server keeps one record at `server/node/<id>`, where `<id>` is 128 random
bits. The record names the host, the pid, the release, when the server started,
whether it is `starting` or `serving`, a beat counter, and how often the server
rewrites it. On Linux it also names the kernel's boot id and the process's pid
namespace.

The server rewrites the record every heartbeat (2 s by default) with `putIf`
against the version it last wrote. The counter changes the bytes, and so the
version, on every write.

### Starting

1. Write the record with `putIf { absent: true }`, state `starting`, and start
   the heartbeat.
2. List `server/node/` and read every other record with its version.
3. Delete a tombstone at once (see below).
4. Retire a record without waiting when this process can prove its server is
   gone: it ran on this kernel (same boot id) in this pid namespace, and its pid
   is either free or this process's own. That is the common restart after a
   crash on one machine.
5. Watch every other record for five of the heartbeats it names (10 s at the
   default). A record whose version changed belongs to a running server. One
   that did not change belongs to a server that stopped without cleaning up, or
   to one whose heartbeats cannot reach the store, which then stops writing (see
   Serving).
6. Retire each unchanged record by replacing it with a tombstone, with `putIf`
   against the version read. If that write gets `conflict`, the record changed
   after all, and its server counts as running.
7. If any server is running and the rule refuses more than one, delete this
   server's own record and exit 1 with `NodeRefusedError`. Otherwise mark the
   record `serving`.

The server starts listening only after step 7. A store with no other records,
the normal case, adds one write and one list to startup and no wait.

A tombstone names the server that wrote it. It stays until the next server
starts and deletes it, so a server that was only paused can say who took its
store over.

Two servers that start together never both serve. If each sees the other's
record change while it watches, both refuse. If one finished listing before the
other wrote its record, the first serves and the second refuses. Either way an
operator who starts two replicas gets at least one clear error and no
corruption.

### Serving

`guardNode` returns a `NodeGuard`. Its `backend` wraps the store, and every
write the server makes through it (`put`, `putIfAbsent`, `putIf`, `delete`,
`consumeNonce`) first checks the guard:

- After the record has been taken over, the write is refused with `BackendError`
  `unavailable` and nothing is written.
- When no heartbeat has landed for two heartbeats (4 s), the write waits for a
  heartbeat first. A server that was paused while another took over finds its
  record taken on that heartbeat and stops before its write.

A heartbeat whose `putIf` gets `conflict` reads the key. If it still holds this
server's own record, an earlier heartbeat landed although its call failed (an S3
PUT whose answer was lost, say), and the server takes that version and writes
again. Otherwise another server retired the record. The guard's `lost` promise
settles with the reason, and `serve` prints it, stops listening and exits 1.

A server cannot learn of a takeover while the store refuses its heartbeats.
Another server can then retire its unchanged record. The first keeps listening
and refuses every write once its last heartbeat is 4 s old, and exits 1 when a
heartbeat next reaches the store.

The time since the last heartbeat that landed is the larger of the monotonic and
the wall-clock gap, because a monotonic clock can stop while a host sleeps.

Reads are not checked. A paused server may answer a read with old data, but
every write that would act on it is checked.

### Stopping

SIGINT and SIGTERM stop the listener and delete the record, so the next server
starts without waiting. A signal during the startup wait deletes the record too,
and `serve` prints `stopped before serving` and exits 0. A second signal waits
for the first stop. Before this change `serve` handled only SIGINT, and SIGTERM,
which `docker stop` sends, ended the process at once.

## Timing

| What                                            | Default | Rule                             |
| ----------------------------------------------- | ------- | -------------------------------- |
| Heartbeat                                       | 2 s     | `DEFAULT_NODE_HEARTBEAT_MS`      |
| A starting server watches a record for          | 10 s    | 5 of that record's heartbeats    |
| A write waits for a heartbeat after             | 4 s     | 2 heartbeats without one landing |
| A late heartbeat checks for other records after | 8 s     | 4 heartbeats since the last one  |

A write can start at most 4 s after the last heartbeat that landed, and a new
server takes over at the earliest 10 s after it. That leaves 6 s for a write to
land after its check.

## Where a second server could still slip through

- **Writes in flight during a pause.** A write that passed its check, then
  paused for longer than 6 s before reaching the store, lands after a new server
  took over. The server orders writes per repository, so writes to different
  repositories can each be past their check when the pause lands, and all of
  them can land. The process tests write one key at a time and observed at most
  one such write. Conditional view writes would close this, because a stale
  write then names an old version and gets `conflict`.
- **`FileBackend` between processes.** Its `putIf` is atomic only within one
  process. A server paused after its heartbeat passed the version check but
  before the rename lands that heartbeat on top of the new server's tombstone
  when it resumes. Such a heartbeat arrives more than four heartbeats after the
  one before, so on a backend whose conditional writes are not `shared` the
  guard lists the node records before trusting it. It stops when another
  server's record is there, unless that record's process is provably gone. The
  paused-process test hit this case once in 40 runs and stopped correctly. On a
  `shared` backend a heartbeat cannot land on a tombstone, so there is no list.
- **A record left by a second server killed while it waited.** SIGKILL during
  the startup wait leaves a `starting` record. On `FileBackend`, if that process
  ran in another pid namespace or on another host, a later heartbeat more than
  four heartbeats late counts it as another server, and the healthy server exits
  1. The restart waits 10 s, retires the record and serves. This fails closed.
- **A late heartbeat while a second server is still starting.** On the same kind
  of backend, a heartbeat more than 8 s late finds a live second server's
  `starting` record and stops the healthy server, though no takeover happened;
  the second server then refuses too, and both exit 1. A takeover needs the
  record unchanged for 10 s, so this can leave no server running, but never two.
- **Separate stores.** Two servers with separate data directories never see each
  other's records. On Fly.io each machine mounts its own volume, so
  `fly scale count 2` starts a second server on an empty store, and a load
  balancer in front of both splits users between them. Keep one machine, as
  [deploy.md](deploy.md) says. The guard protects one store from two writers,
  not one deployment from two stores.
- **Servers from before this change.** An older `serve` writes no record and
  checks none. During a rolling upgrade, an older and a newer server on one
  store do not see each other.
- **Clocks.** None are compared between servers. Each server judges another's
  record only by whether its version changes while it watches, measured on its
  own clock.

## Operations

### What an operator sees

A second server on a store exits 1 after watching the first one's record for
five of its heartbeats, 10 s at the default heartbeat:

```text
waiting 10.0 s to see whether this store's other server is still running (node 69676fce on kvm, pid 395400, thaddeus 0.1.14-alpha, serving since 2026-12-10T11:14:59.582Z)
error: another thaddeus server is running on this store (node 69676fce on kvm, pid 395400, thaddeus 0.1.14-alpha, serving since 2026-12-10T11:14:59.582Z), and this server orders each repository's writes in its own process, so two servers on one store would overwrite each other's view updates. Stop it first, or give each server its own store
```

A server that another one took the store over from exits 1:

```text
error: another thaddeus server (node e60d7a05 on kvm, pid 416290) found this server's node record unchanged, judged it stopped and took over the store. This server has stopped serving.
```

### Restart after a crash

A server killed with SIGKILL, or by the out-of-memory killer, leaves its record
behind. A server restarted on the same machine in the same pid namespace proves
the old pid gone and starts without waiting. A container restart gets a new pid
namespace, and a new machine a new boot id, so those wait 10 s, then retire the
record and start.

Do not delete records under `server/node/` by hand while a server may be
running. A record that stays unchanged for 10 s is retired on the next start.

### Backups, inventories and copies

A running server's record shows in `thaddeus store-inventory` and is copied by
`thaddeus store-copy`. Both are meant for stopped stores, and a server stopped
with SIGINT or SIGTERM leaves no record. A record copied from a crashed server
is retired by the first server started on the copy, after the wait above. That
server replaces the record with a tombstone at the same key, so `store-verify`
then reports the key as changed; a later start deletes the tombstone, and the
key is then missing. Verify a copy before starting a server on it.

### Cost

Each heartbeat is one conditional write. At 2 s that is about 1.3 million writes
a month per server. On S3 that is a PUT each, about $6.50 a month at $0.005 per
1,000 requests; on R2, about $5.85 at $4.50 per million. Startup adds one list
and one read per other record.
