# @thaddeus.run/cache

Node-local caches for a trusted Thaddeus service. Many workspaces read the same
immutable base revision; these caches let one node fetch each object from the
durable backend once and serve it to every workspace, agent and credential after
that.

- `ObjectCache` is a read-through cache for immutable objects. It keeps only
  bytes its `verify` function accepts for the name, such as a content address
  that hashes to them, so a mutable record (a head, a policy, a migration state)
  is refused and never kept. Concurrent callers for one name share one origin
  fetch. Entries live in memory and, optionally, in a directory that survives
  restarts, each tier within its own byte budget.
- `DerivedCache` keeps results computed from immutable inputs, keyed by the
  inputs' content addresses, a partition (normally the tenant) and the version
  of the code that computed them. Raising the version is the only invalidation a
  result ever needs.
- `LocalCacheKey` seals every entry the disk tier writes, bound to the entry it
  belongs to. `CacheCipher` is the interface a KMS-backed key implements.

```ts
import { LocalCacheKey, ObjectCache } from '@thaddeus.run/cache';
import { Migrator, verifyTrustedObject } from '@thaddeus.run/migrate';

const objects = await ObjectCache.open({
  source: (name) => backend.get(name),
  verify: verifyTrustedObject,
  memoryBytes: 256 * 1024 * 1024,
  disk: {
    dir: '/var/cache/thaddeus/objects',
    maxBytes: 8 * 1024 ** 3,
    cipher: LocalCacheKey.fromBytes(cacheKeyBytes),
  },
});
const migrator = new Migrator({
  authority,
  custody,
  backend,
  contentCache: objects,
});
```

The migrator checks a caller's authorization before it asks the cache, and key
custody checks it again before plaintext leaves, so the cache holds sealed
records and never a key. Steps that must prove what the backend holds, such as
`verify` and `export`, read the backend.

A disk entry that fails its checks (cut short, rotted, moved under another name,
sealed under another key) is deleted and fetched again. Writes go through a
staging directory and a rename, and `open` deletes whatever a killed process
left in staging. A disk tier that fails costs only the cache: reads go to the
origin. One process owns a directory at a time, through `<dir>/lock`.

`stats()` reports hits per tier, origin fetches and their bytes, fetches that
joined another, evictions, corrupt and stale entries, recovered staging files,
disk errors, and the bytes each tier holds.

The
[design](../../docs/superpowers/specs/2026-12-09-tha-70-shared-object-caches-design.md)
has the full contract and its limits, and the
[verification](../../docs/tha-70-verification.md) what was observed.
