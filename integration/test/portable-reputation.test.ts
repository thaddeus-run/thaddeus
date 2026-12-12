import { signDelegation } from '@thaddeus.run/agent';
import { Client } from '@thaddeus.run/client';
import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import { signClaim } from '@thaddeus.run/reputation';
import { createServer } from '@thaddeus.run/server';
import { beforeAll, describe, expect, test } from 'bun:test';

beforeAll(async () => {
  await ready();
});

async function commitWithClaim(
  subject: Identity,
  name: string,
  path: string,
  at: string
) {
  const repo = new Platform().createRepo(name);
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: subject,
    name: 'portable',
  });
  ws.write(path, new TextEncoder().encode('fn portable() {}'));
  const [op] = await ws.commit(subject);
  if (op === undefined) throw new Error('expected one committed op');
  const claim = signClaim(
    { repo: name, ref: op.id, kind: 'merge', at },
    subject
  );
  return { repo, heads: repo.log.heads('portable'), claim };
}

const connect = (
  url: string,
  id: Identity,
  srv: ReturnType<typeof createServer>
) => new Client(url, id, srv.fetch.bind(srv));

describe('portable reputation between real server instances', () => {
  test('foreign proofs are retained, policy-trusted explicitly, and durable', async () => {
    const [subject, ownerId, sourceHost] = [
      Identity.create(),
      Identity.create(),
      Identity.create(),
    ];
    const srcSrv = createServer({
      backend: new MemoryBackend(),
      host: sourceHost,
    });
    const source = connect('http://source', subject, srcSrv);
    const sourceOwner = connect('http://source', ownerId, srcSrv);

    await sourceOwner.createRepo('source');
    await sourceOwner.grant(
      'source',
      signDelegation(
        { agent: subject.did, paths: ['**'], maxChanges: 10, maxSpend: 100 },
        ownerId
      )
    );
    const src = await commitWithClaim(
      subject,
      'source',
      'source-proof.rs',
      '2026-07-11T00:00:00Z'
    );
    await source.push('source', src.repo, src.heads);
    expect(
      await sourceOwner.land('source', src.repo, src.heads, 'main', [src.claim])
    ).toMatchObject({ landed: true });
    const archive = await source.exportReputation(subject.did);
    expect(archive.contributions).toHaveLength(1);

    const destBackend = new MemoryBackend();
    const untrusted = connect(
      'http://destination',
      subject,
      createServer({
        backend: destBackend,
        minMerges: 1,
        trustedReputationHosts: [Identity.create().did],
      })
    );
    expect(await untrusted.importReputation(archive)).toMatchObject({
      imported: 1,
      duplicates: 0,
    });
    expect(await untrusted.reputation(subject.did)).toMatchObject({
      attested: 0,
      untrusted: 1,
    });
    await untrusted.createRepo('destination');
    const dst = await commitWithClaim(
      subject,
      'destination',
      'dst.rs',
      '2026-07-11T00:01:00Z'
    );
    await untrusted.push('destination', dst.repo, dst.heads);
    expect(
      await untrusted.land('destination', dst.repo, dst.heads, 'main', [
        dst.claim,
      ])
    ).toMatchObject({ landed: false });

    const trusted = connect(
      'http://destination',
      subject,
      createServer({
        backend: destBackend,
        minMerges: 1,
        trustedReputationHosts: [sourceHost.did],
      })
    );
    expect(await trusted.reputation(subject.did)).toMatchObject({
      attested: 1,
      untrusted: 0,
    });
    expect(await trusted.importReputation(archive)).toMatchObject({
      imported: 0,
      duplicates: 1,
    });
    expect(
      await trusted.land('destination', dst.repo, dst.heads, 'main', [
        dst.claim,
      ])
    ).toMatchObject({ landed: true });
  });
});
