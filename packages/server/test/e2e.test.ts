import { signDelegation } from '@thaddeus.run/agent';
import { signSymbolOp } from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { FileBackend } from '@thaddeus.run/persist';
import { signProvenance } from '@thaddeus.run/provenance';
import { signClaim } from '@thaddeus.run/reputation';
import { signVeto } from '@thaddeus.run/review';
import { AccessDenied, MemoryStore } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type Bundle,
  decodeBundle,
  encodeBundle,
  encodeClaim,
  encodeDelegation,
} from '../src/dto';
import { createServer } from '../src/server';
import { signRequest } from '../src/sign';
import {
  commitLocal,
  createRepoBody,
  dec,
  enc,
  expectRejects,
  landBody as signedLandBody,
} from './helpers';

beforeAll(ready);
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-server-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function httpClient(base: string) {
  const post = (path: string, bodyObj: unknown, signer: Identity) => {
    const body = enc(JSON.stringify(bodyObj));
    const h = signRequest('POST', path, body, signer, new Date().toISOString());
    return fetch(`${base}${path}`, {
      method: 'POST',
      body,
      headers: {
        'x-thaddeus-did': h.did,
        'x-thaddeus-timestamp': h.timestamp,
        'x-thaddeus-nonce': h.nonce,
        'x-thaddeus-signature': h.signature,
      },
    });
  };
  const get = (path: string) => fetch(`${base}${path}`);
  const landBody = (
    name: string,
    heads: readonly string[],
    owner: Identity,
    extra: Record<string, unknown> = {}
  ) =>
    signedLandBody(
      (req) => {
        const url = new URL(req.url);
        return fetch(`${base}${url.pathname}${url.search}`);
      },
      name,
      heads,
      owner,
      'main',
      extra
    );
  return { post, get, landBody };
}

async function hydrate(pulled: ReturnType<typeof decodeBundle>) {
  const store = new MemoryStore();
  const log = new OpLog(store);
  for (const o of pulled.objects) {
    await store.ingest(
      o,
      pulled.caps.filter((c) => c.object === o.plaintext_id)
    );
  }
  for (const op of pulled.ops) await log.ingest(op);
  log.view('main', log.heads());
  return { store, log };
}

describe('server e2e over real HTTP', () => {
  test('clone round-trip carries provenance (P04) and SymbolOp (P08) across restart', async () => {
    const root = mkdtempSync(join(tmp, 'roundtrip-'));
    const a = Identity.create();
    const srv1 = createServer({ backend: new FileBackend(root) });
    const http1 = Bun.serve({ port: 0, fetch: srv1.fetch });
    const c1 = httpClient(`http://localhost:${http1.port}`);

    let opId = '';
    try {
      await c1.post('/repos', createRepoBody('acme/web', a), a);
      const local = await commitLocal(a, 'src/auth.rs', {
        content: 'fn refresh() {}',
      });
      opId = local.ops[0].id;
      const why = signProvenance(
        {
          op: opId,
          actor_kind: 'agent:claude@1',
          intent: 'fix race in refresh',
          reasoning: 'added a mutex',
          task: null,
          prompt_ref: null,
          prompt: null,
        },
        a
      );
      const symop = signSymbolOp(
        {
          kind: 'rename-symbol',
          symbol: 'sym-refresh',
          from: 'refresh',
          to: 'refreshToken',
          base: null,
        },
        a
      );
      const extras = encodeBundle([], [], [], [why], [], [symop]);
      const pushed = (await (
        await c1.post(
          '/repos/acme%2Fweb/push',
          { ...local.bundle, prov: extras.prov, symop: extras.symop },
          a
        )
      ).json()) as { accepted: { symop: number } };
      expect(pushed.accepted.symop).toBe(1);
      expect(
        await (
          await c1.post(
            '/repos/acme%2Fweb/land',
            await c1.landBody('acme/web', local.heads, a),
            a
          )
        ).json()
      ).toMatchObject({ landed: true });

      const pulled = decodeBundle(
        (await (
          await c1.get('/repos/acme%2Fweb/pull?view=main')
        ).json()) as Bundle
      );
      const { store, log } = await hydrate(pulled);
      const ref = log.materialize('main', a).get('src/auth.rs')?.ref;
      expect(dec(await store.get(ref!, a))).toBe('fn refresh() {}');
      expect(pulled.prov.map((p) => p.intent)).toContain('fix race in refresh');
      expect(pulled.symop.map((s) => s.to)).toContain('refreshToken');
    } finally {
      await http1.stop(true);
    }

    const srv2 = createServer({ backend: new FileBackend(root) });
    const http2 = Bun.serve({ port: 0, fetch: srv2.fetch });
    const c2 = httpClient(`http://localhost:${http2.port}`);
    try {
      const repull = decodeBundle(
        (await (
          await c2.get('/repos/acme%2Fweb/pull?view=main')
        ).json()) as Bundle
      );
      const { store, log } = await hydrate(repull);
      const ref = log.materialize('main', a).get('src/auth.rs')?.ref;
      expect(dec(await store.get(ref!, a))).toBe('fn refresh() {}');
      expect(repull.prov.map((p) => p.op)).toContain(opId);
      expect(repull.symop.map((s) => s.symbol)).toContain('sym-refresh');
    } finally {
      await http2.stop(true);
    }
  });

  test('attested merge (P07), tier gate, and standing veto (P10) survive HTTP restart', async () => {
    const root = mkdtempSync(join(tmp, 'rep-veto-'));
    const owner = Identity.create();
    const a = Identity.create();
    const host = Identity.create();

    const srv1 = createServer({ backend: new FileBackend(root), host });
    const http1 = Bun.serve({ port: 0, fetch: srv1.fetch });
    const c1 = httpClient(`http://localhost:${http1.port}`);
    let vetoedHeads: string[] = [];
    try {
      await c1.post('/repos', createRepoBody('r', owner), owner);
      await c1.post(
        '/repos/r/grants',
        {
          delegation: encodeDelegation(
            signDelegation(
              { agent: a.did, paths: ['**'], maxChanges: 100, maxSpend: 100 },
              owner
            )
          ),
        },
        owner
      );

      const okCommit = await commitLocal(a, 'src/a.rs', {
        content: 'fn a() {}',
      });
      await c1.post('/repos/r/push', okCommit.bundle, a);
      const claim = signClaim(
        {
          repo: 'r',
          ref: okCommit.ops[0].id,
          kind: 'merge',
          at: new Date().toISOString(),
        },
        a
      );
      expect(
        await (
          await c1.post(
            '/repos/r/land',
            await c1.landBody('r', okCommit.heads, owner, {
              contrib: [encodeClaim(claim)],
            }),
            owner
          )
        ).json()
      ).toMatchObject({ landed: true });
      expect(
        await (await c1.get(`/reputation/${encodeURIComponent(a.did)}`)).json()
      ).toMatchObject({ attested: 1, byKind: { merge: 1 } });

      const vetoed = await commitLocal(owner, 'src/secret.rs', {
        content: 'const k = 1;',
      });
      vetoedHeads = vetoed.heads;
      await c1.post('/repos/r/push', vetoed.bundle, owner);
      const veto = signVeto(
        {
          op: vetoed.ops[0].id,
          reason: 'ships a secret',
          at: new Date().toISOString(),
        },
        owner
      );
      expect(
        await (
          await c1.post(
            '/repos/r/push',
            encodeBundle([], [], [], [], [veto]),
            owner
          )
        ).json()
      ).toMatchObject({ accepted: { veto: 1 } });
      expect(
        await (
          await c1.post(
            '/repos/r/land',
            await c1.landBody('r', vetoedHeads, owner),
            owner
          )
        ).json()
      ).toMatchObject({
        landed: false,
        reason: expect.stringContaining('veto'),
      });
    } finally {
      await http1.stop(true);
    }

    const srv2 = createServer({
      backend: new FileBackend(root),
      host,
      minMerges: 1,
    });
    const http2 = Bun.serve({ port: 0, fetch: srv2.fetch });
    const c2 = httpClient(`http://localhost:${http2.port}`);
    try {
      expect(
        await (await c2.get(`/reputation/${encodeURIComponent(a.did)}`)).json()
      ).toMatchObject({ attested: 1, byKind: { merge: 1 } });

      // Attested merge survives restart and clears minMerges=1.
      const next = await commitLocal(a, 'src/b.rs', { content: 'fn b() {}' });
      await c2.post('/repos/r/push', next.bundle, a);
      const claim2 = signClaim(
        {
          repo: 'r',
          ref: next.ops[0].id,
          kind: 'merge',
          at: new Date().toISOString(),
        },
        a
      );
      expect(
        await (
          await c2.post(
            '/repos/r/land',
            await c2.landBody('r', next.heads, owner, {
              contrib: [encodeClaim(claim2)],
            }),
            owner
          )
        ).json()
      ).toMatchObject({ landed: true });

      expect(
        await (
          await c2.post(
            '/repos/r/land',
            await c2.landBody('r', vetoedHeads, owner),
            owner
          )
        ).json()
      ).toMatchObject({
        landed: false,
        reason: expect.stringContaining('veto'),
      });
    } finally {
      await http2.stop(true);
    }
  });

  test('decryption-bounded over the wire: B cannot decrypt until A grants and re-pushes caps', async () => {
    const root = mkdtempSync(join(tmp, 'grant-'));
    const a = Identity.create();
    const b = Identity.create();
    const srv = createServer({ backend: new FileBackend(root) });
    const http = Bun.serve({ port: 0, fetch: srv.fetch });
    const c = httpClient(`http://localhost:${http.port}`);

    try {
      await c.post('/repos', createRepoBody('r', a), a);
      const local = await commitLocal(a, 'f.rs', { content: 'secret' });
      await c.post('/repos/r/push', local.bundle, a);
      await c.post('/repos/r/land', await c.landBody('r', local.heads, a), a);

      const pulled1 = decodeBundle(
        (await (await c.get('/repos/r/pull?view=main')).json()) as Bundle
      );
      const h1 = await hydrate(pulled1);
      const ref1 = h1.log.materialize('main', b).get('f.rs')?.ref;
      await expectRejects(h1.store.get(ref1!, b), AccessDenied);

      await local.store.grant(local.ref!, b.toPublic(), a);
      const aObj = local.store.current(local.ref!.plaintext_id)!;
      await c.post(
        '/repos/r/push',
        encodeBundle(
          [],
          [aObj],
          [...local.store.caps(local.ref!.plaintext_id)]
        ),
        a
      );

      const pulled2 = decodeBundle(
        (await (await c.get('/repos/r/pull?view=main')).json()) as Bundle
      );
      const h2 = await hydrate(pulled2);
      const ref2 = h2.log.materialize('main', b).get('f.rs')?.ref;
      expect(dec(await h2.store.get(ref2!, b))).toBe('secret');
    } finally {
      await http.stop(true);
    }
  });
});
