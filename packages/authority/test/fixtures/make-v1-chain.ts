// Writes v1-chain.json: a tenant and a two-record head chain exactly as the
// authority wrote them before head record format 2 (commit dff5e57). Run once
// with that code; the file it wrote is checked in, and the format-1 tests
// read it so that later code is held to records it did not write itself.
// Running it again would replace those records with ones the current code
// wrote, which defeats the fixture. It is kept to show how they were made.
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Authority, proveAction, proveIssue, signActorClaim } from '../../src';

await ready();
const seed = (n: number) => new Uint8Array(32).fill(n);
const service = Identity.fromSeed(seed(1));
const admin = Identity.fromSeed(seed(2));
const worker = Identity.fromSeed(seed(3));
const agent = Identity.fromSeed(seed(4));
const now = Date.UTC(2026, 10, 20, 12, 0, 0);
const backend = new MemoryBackend();
const authority = await Authority.open({
  backend,
  signer: service,
  now: () => now,
});
const integrate = [
  { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
];
await authority.createTenant('acme', {
  admins: [admin.did],
  members: [
    { subject: worker.did, kind: 'worker', grants: integrate },
    {
      subject: agent.did,
      kind: 'agent',
      grants: [{ repo: 'app', scopes: ['review'], paths: ['**'] }],
    },
  ],
});
const request = {
  service: authority.did,
  tenant: 'acme',
  principal: worker.did,
  subject: worker.did,
  kind: 'worker' as const,
  grants: integrate,
};
const { token } = await authority.issue(
  request,
  proveIssue(worker, request, { now })
);
const action = {
  scope: 'integrate' as const,
  tenant: 'acme',
  repo: 'app',
  paths: ['**'],
};
const auth = () =>
  authority.authorize(
    token,
    action,
    proveAction(worker, token, action, { now })
  );
const first = await authority.advance(await auth(), {
  view: 'main',
  expectedVersion: null,
  revision: 'rev-1',
  changedPaths: ['src/a.ts'],
});
const content = {
  tenant: 'acme',
  repo: 'app',
  view: 'main',
  version: 1,
  previous: first.id,
  revision: 'rev-2',
  paths: ['src/b.ts'],
};
const second = await authority.advance(await auth(), {
  view: 'main',
  expectedVersion: 0,
  revision: 'rev-2',
  changedPaths: ['src/b.ts'],
  actorClaims: [signActorClaim(agent, content)],
});
const records: Record<string, string> = {};
for (const prefix of ['authority/policy/', 'authority/head/']) {
  for (const key of await backend.list(prefix)) {
    const bytes = await backend.get(key);
    if (bytes !== undefined)
      records[key] = Buffer.from(bytes).toString('base64');
  }
}
writeFileSync(
  join(import.meta.dir, 'v1-chain.json'),
  `${JSON.stringify({ writtenBy: 'dff5e57', now, seeds: { service: 1, admin: 2, worker: 3, agent: 4 }, heads: [first.id, second.id], records }, null, 2)}\n`
);
