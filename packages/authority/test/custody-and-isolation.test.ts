import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import sodium from 'libsodium-wrappers-sumo';

import {
  Authority,
  Authorization,
  canonicalGrants,
  type Grant,
  KeyCustody,
  LocalRootKey,
  proveRevoke,
} from '../src';
import {
  act,
  bytes,
  changePolicy,
  fileBackend,
  grant,
  Identity,
  issue,
  member,
  policy,
  refused,
  revoke,
  tempDir,
  TENANT,
  text,
  use,
  world,
} from './helpers';

const SRC_GRANTS = [grant(['read', 'edit'], ['src/**'])];
const ALL_BUT_SECRETS: Grant = grant(['read'], ['**'], 'app', [
  '.env',
  'src/auth/**',
]);

async function custodyWorld(options: Parameters<typeof world>[0] = {}) {
  const w = await world(options);
  const admin = Identity.create();
  const agent = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy([admin], [member(agent, 'agent', SRC_GRANTS)])
  );
  const token = await issue(w, agent, {
    tenant: TENANT,
    kind: 'agent',
    grants: SRC_GRANTS,
  });
  const as = (scope: 'read' | 'edit', path = 'src/a.ts') =>
    use(w, agent, token, act(scope, [path]));
  return { w, admin, agent, token, as };
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

async function twoTenants() {
  const w = await world();
  const adminA = Identity.create();
  const adminB = Identity.create();
  const shared = Identity.create();
  const g = [grant(['read', 'edit'])];
  await w.authority.createTenant(
    'tenant-a',
    policy([adminA], [member(shared, 'agent', g)])
  );
  await w.authority.createTenant(
    'tenant-b',
    policy([adminB], [member(shared, 'agent', g)])
  );
  const tokenA = await issue(w, shared, {
    tenant: 'tenant-a',
    kind: 'agent',
    grants: g,
  });
  const tokenB = await issue(w, shared, {
    tenant: 'tenant-b',
    kind: 'agent',
    grants: g,
  });
  return { w, adminA, adminB, shared, tokenA, tokenB };
}

async function exclusionWorld(grants: Grant[] = [ALL_BUT_SECRETS]) {
  const w = await world();
  const admin = Identity.create();
  const alice = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy([admin], [member(alice, 'human', grants)])
  );
  const token = await issue(w, alice, {
    tenant: TENANT,
    kind: 'human',
    grants,
  });
  return { w, admin, alice, token };
}

describe('key custody', () => {
  test('seals and opens with plaintext audit, enforces scope/path, and binds ciphertext to path', async () => {
    const { w, agent, token, as } = await custodyWorld();
    const sealed = await w.custody.seal(
      await as('edit'),
      'src/a.ts',
      bytes('hello')
    );
    expect(
      text(await w.custody.open(await as('read'), 'src/a.ts', sealed))
    ).toBe('hello');

    await refused(
      w.custody.open(await as('edit'), 'src/a.ts', sealed),
      'scope_denied'
    );
    await refused(
      w.custody.seal(await as('read'), 'src/a.ts', bytes('y')),
      'scope_denied'
    );
    await refused(
      w.custody.open(await as('read'), 'src/b.ts', sealed),
      'scope_denied'
    );

    const readAll = await use(w, agent, token, act('read', ['src/**']));
    await refused(
      w.custody.open(readAll, 'src/b.ts', sealed),
      'decrypt_failed'
    );

    const plaintext = (await w.authority.audit(TENANT)).filter((r) =>
      r.event.startsWith('plaintext.')
    );
    expect(
      plaintext.slice(0, 5).map((r) => [r.event, r.outcome, r.code])
    ).toEqual([
      ['plaintext.write', 'allow', undefined],
      ['plaintext.read', 'allow', undefined],
      ['plaintext.read', 'deny', 'scope_denied'],
      ['plaintext.write', 'deny', 'scope_denied'],
      ['plaintext.read', 'deny', 'scope_denied'],
    ]);
    expect(plaintext[0]).toMatchObject({
      subject: agent.did,
      paths: ['src/a.ts'],
    });
    expect(plaintext.every((r) => typeof r.credential === 'string')).toBe(true);
  });

  test('storage holds only wrapped data keys and never plaintext or root key bytes', async () => {
    const backend = new MemoryBackend();
    const { w, as } = await custodyWorld({ backend });
    const secret = bytes('the plaintext nobody should find on disk');
    await w.custody.seal(await as('edit'), 'src/a.ts', secret);

    const [keyName] = await backend.list('authority/key/');
    const record = decodeRecord(
      (await backend.get(keyName ?? '')) ?? new Uint8Array()
    ) as { wrapped: Uint8Array };
    await sodium.ready;
    const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
    const dataKey = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      record.wrapped.subarray(n),
      new TextEncoder().encode(
        JSON.stringify(['thaddeus.authority.data-key.v1', TENANT, 'app', 1])
      ),
      record.wrapped.subarray(0, n),
      w.rootBytes
    );
    expect(dataKey).toHaveLength(32);

    for (const key of await backend.list('')) {
      const raw = await backend.get(key);
      if (raw === undefined) continue;
      expect(containsBytes(raw, dataKey)).toBe(false);
      expect(containsBytes(raw, secret)).toBe(false);
      expect(containsBytes(raw, w.rootBytes)).toBe(false);
    }
    expect(JSON.stringify(w.custody)).toBe('{}');
    expect(Object.keys(w.root)).toEqual(['id']);
  });

  test('wrapped keys bind to their root key across restarts and to their repository', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { w, as } = await custodyWorld({ backend: fileBackend(dir) });
      const sealed = await w.custody.seal(
        await as('edit'),
        'src/a.ts',
        bytes('kept')
      );
      const same = new KeyCustody({
        authority: w.authority,
        backend: fileBackend(dir),
        root: LocalRootKey.fromBytes(w.rootBytes),
      });
      expect(text(await same.open(await as('read'), 'src/a.ts', sealed))).toBe(
        'kept'
      );
      const wrong = new KeyCustody({
        authority: w.authority,
        backend: fileBackend(dir),
        root: LocalRootKey.fromBytes(
          crypto.getRandomValues(new Uint8Array(32))
        ),
      });
      await refused(
        wrong.open(await as('read'), 'src/a.ts', sealed),
        'decrypt_failed'
      );
    } finally {
      cleanup();
    }

    const backend = new MemoryBackend();
    const w = await world({ backend });
    const admin = Identity.create();
    const agent = Identity.create();
    const both = [
      grant(['read', 'edit'], ['**'], 'app'),
      grant(['read', 'edit'], ['**'], 'lib'),
    ];
    await w.authority.createTenant(
      TENANT,
      policy([admin], [member(agent, 'agent', both)])
    );
    const tok = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: both,
    });
    const repoAct = (scope: 'read' | 'edit', repo: string) =>
      use(w, agent, tok, act(scope, ['a.ts'], repo));
    await w.custody.seal(await repoAct('edit', 'app'), 'a.ts', bytes('app'));
    const [appKey = ''] = await backend.list('authority/key/');
    const probe = await w.custody.seal(
      await repoAct('edit', 'lib'),
      'a.ts',
      bytes('lib')
    );
    const libKey =
      (await backend.list('authority/key/')).find((k) => k !== appKey) ?? '';
    await backend.put(libKey, (await backend.get(appKey)) ?? new Uint8Array());
    const reopened = new KeyCustody({
      authority: w.authority,
      backend,
      root: w.root,
    });
    await refused(
      reopened.open(await repoAct('read', 'lib'), 'a.ts', probe),
      'decrypt_failed'
    );
  });

  test('fails closed when audit writes fail or revocation lands mid-read', async () => {
    const b1 = new MemoryBackend();
    const s1 = await custodyWorld({ backend: b1 });
    const sealed1 = await s1.w.custody.seal(
      await s1.as('edit'),
      'src/a.ts',
      bytes('secret')
    );
    const read1 = await s1.as('read');
    const put1 = b1.put.bind(b1);
    b1.put = async (key, value) => {
      if (key.startsWith('authority/audit/'))
        throw new Error('audit disk full');
      return put1(key, value);
    };
    let caught: unknown;
    try {
      await s1.w.custody.open(read1, 'src/a.ts', sealed1);
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('audit disk full');

    const b2 = new MemoryBackend();
    const s2 = await custodyWorld({ backend: b2 });
    const sealed2 = await s2.w.custody.seal(
      await s2.as('edit'),
      'src/a.ts',
      bytes('secret')
    );
    const read2 = await s2.as('read');
    const peer = await s2.w.reopen();
    const put2 = b2.put.bind(b2);
    let revoking = false;
    b2.put = async (key, value) => {
      const rec = key.startsWith('authority/audit/')
        ? (decodeRecord(value) as { event: string; outcome: string })
        : undefined;
      if (
        !revoking &&
        rec?.event === 'plaintext.read' &&
        rec.outcome === 'allow'
      ) {
        revoking = true;
        const req = {
          service: s2.w.authority.did,
          tenant: TENANT,
          actor: s2.admin.did,
          target: { did: s2.agent.did },
        };
        await peer.authority.revoke(
          req,
          proveRevoke(s2.admin, req, { now: s2.w.clock.now() })
        );
      }
      return put2(key, value);
    };
    await refused(s2.w.custody.open(read2, 'src/a.ts', sealed2), 'revoked');
  });

  test('rejects foreign, forged, mutated, or prototype-tampered authorizations', async () => {
    const { w, as } = await custodyWorld();
    const sealedA = await w.custody.seal(
      await as('edit'),
      'src/a.ts',
      bytes('a')
    );
    const sealedB = await w.custody.seal(
      await as('edit', 'src/b.ts'),
      'src/b.ts',
      bytes('b')
    );
    const narrow = await as('read');

    const original = Object.getOwnPropertyDescriptor(
      Authorization.prototype,
      'allows'
    );
    Object.defineProperty(Authorization.prototype, 'allows', {
      value: () => true,
      configurable: true,
      writable: true,
    });
    try {
      expect(narrow.allows('src/b.ts')).toBe(true);
      await refused(
        w.custody.open(narrow, 'src/b.ts', sealedB),
        'scope_denied'
      );
    } finally {
      if (original !== undefined) {
        Object.defineProperty(Authorization.prototype, 'allows', original);
      }
    }
    expect(narrow.allows('src/b.ts')).toBe(false);

    const other = await Authority.open({
      backend: new MemoryBackend(),
      signer: Identity.create(),
    });
    const foreign = new KeyCustody({
      authority: other,
      backend: w.backend,
      root: w.root,
    });
    await refused(
      foreign.open(await as('read'), 'src/a.ts', sealedA),
      'bad_credential'
    );
    expect(() => {
      (narrow as unknown as { paths: string[] }).paths = ['src/**'];
    }).toThrow(TypeError);
    expect(() => {
      (narrow.paths as string[]).push('src/b.ts');
    }).toThrow(TypeError);
    const fake = Object.fromEntries(
      Object.entries(await as('read'))
    ) as unknown as Parameters<typeof w.custody.open>[0];
    await refused(w.custody.open(fake, 'src/a.ts', sealedA), 'bad_credential');
  });
});

describe('tenant isolation', () => {
  test('tenants isolate credentials, same-named repo content keys, and audit logs', async () => {
    const { w, shared, tokenA, tokenB } = await twoTenants();
    await refused(
      use(w, shared, tokenA, act('read', ['src/a.ts'], 'app', 'tenant-b')),
      'wrong_tenant'
    );

    const editA = await use(
      w,
      shared,
      tokenA,
      act('edit', ['src/a.ts'], 'app', 'tenant-a')
    );
    const sealed = await w.custody.seal(editA, 'src/a.ts', bytes('tenant a'));
    const readA = await use(
      w,
      shared,
      tokenA,
      act('read', ['src/a.ts'], 'app', 'tenant-a')
    );
    expect(text(await w.custody.open(readA, 'src/a.ts', sealed))).toBe(
      'tenant a'
    );
    const readB = await use(
      w,
      shared,
      tokenB,
      act('read', ['src/a.ts'], 'app', 'tenant-b')
    );
    await refused(w.custody.open(readB, 'src/a.ts', sealed), 'decrypt_failed');

    const logA = await w.authority.audit('tenant-a');
    const logB = await w.authority.audit('tenant-b');
    expect(logA.length).toBeGreaterThan(0);
    expect(logA.every((r) => r.tenant === 'tenant-a')).toBe(true);
    expect(logB.every((r) => r.tenant === 'tenant-b')).toBe(true);
  });

  test('tenants isolate revocation and admin boundaries and enforce unique valid names', async () => {
    const { w, adminA, shared, tokenA, tokenB } = await twoTenants();
    await revoke(w, 'tenant-a', adminA, { did: shared.did });
    await refused(
      use(w, shared, tokenA, act('read', ['src/a.ts'], 'app', 'tenant-a')),
      'revoked'
    );
    await use(w, shared, tokenB, act('read', ['src/a.ts'], 'app', 'tenant-b'));

    const beforeB = (await w.authority.audit('tenant-b')).length;
    await refused(
      revoke(w, 'tenant-b', adminA, { did: shared.did }),
      'not_a_member'
    );
    expect(await w.authority.audit('tenant-b')).toHaveLength(beforeB);
    await refused(
      revoke(w, 'tenant-a', adminA, { credential: tokenB }),
      'wrong_tenant'
    );
    await use(w, shared, tokenB, act('read', ['src/a.ts'], 'app', 'tenant-b'));

    await refused(
      w.authority.createTenant('tenant-a', policy([adminA], [])),
      'tenant_exists'
    );
    await refused(
      () => w.authority.createTenant('Tenant A', policy([adminA], [])),
      'malformed'
    );
  });
});

describe('path exclusions', () => {
  test('excluded paths block direct/wildcard requests unless matched and override same-scope grants', async () => {
    const { w, alice, token } = await exclusionWorld([
      ALL_BUT_SECRETS,
      grant(['read'], ['src/auth/**']),
      grant(['edit'], ['src/**']),
      grant(['read'], ['**'], 'other'),
    ]);
    expect(
      (await use(w, alice, token, act('read', ['src/a.ts']))).allows('src/a.ts')
    ).toBe(true);
    for (const p of [
      '.env',
      'src/auth/login.ts',
      'src/auth/deep/key.ts',
      'src/auth/**',
      '**',
      'src/**',
    ]) {
      await refused(use(w, alice, token, act('read', [p])), 'scope_denied');
    }
    await refused(
      use(w, alice, token, act('read', ['**'], 'app', TENANT, ['src/auth/**'])),
      'scope_denied'
    );

    const auth = await use(
      w,
      alice,
      token,
      act('read', ['**'], 'app', TENANT, ['.env', 'src/auth/**'])
    );
    expect(auth.except).toEqual(['.env', 'src/auth/**']);
    expect([
      auth.allows('src/a.ts'),
      auth.allows('README.md'),
      auth.allows('.env'),
      auth.allows('src/auth/login.ts'),
    ]).toEqual([true, true, false, false]);

    const narrower = await use(
      w,
      alice,
      token,
      act('read', ['**'], 'app', TENANT, ['.env', 'src/**'])
    );
    expect([narrower.allows('src/a.ts'), narrower.allows('README.md')]).toEqual(
      [false, true]
    );
    const src = await use(
      w,
      alice,
      token,
      act('read', ['src/**'], 'app', TENANT, ['src/auth/**'])
    );
    expect([src.allows('src/a.ts'), src.allows('src/auth/login.ts')]).toEqual([
      true,
      false,
    ]);

    expect(
      (await use(w, alice, token, act('edit', ['src/auth/login.ts']))).allows(
        'src/auth/login.ts'
      )
    ).toBe(true);
    expect(
      (await use(w, alice, token, act('read', ['**'], 'other'))).allows('.env')
    ).toBe(true);
  });

  test('key custody and history advancement enforce excluded paths', async () => {
    const w = await world();
    const admin = Identity.create();
    const alice = Identity.create();
    const full = [grant(['read', 'edit'])];
    const intGrant = grant(['integrate'], ['**'], 'app', ['deploy/**']);
    await w.authority.createTenant(
      TENANT,
      policy(
        [admin],
        [
          member(admin, 'human', full),
          member(alice, 'human', [ALL_BUT_SECRETS, intGrant]),
        ]
      )
    );
    const adminTok = await issue(w, admin, {
      tenant: TENANT,
      kind: 'human',
      grants: full,
    });
    const edit = await use(w, admin, adminTok, act('edit', ['**']));
    const env = await w.custody.seal(edit, '.env', bytes('TOKEN=1'));
    const a = await w.custody.seal(edit, 'src/a.ts', bytes('export {}'));

    const aliceTok = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [ALL_BUT_SECRETS, intGrant],
    });
    const readAuth = await use(
      w,
      alice,
      aliceTok,
      act('read', ['**'], 'app', TENANT, ['.env', 'src/auth/**'])
    );
    expect(text(await w.custody.open(readAuth, 'src/a.ts', a))).toBe(
      'export {}'
    );
    await refused(w.custody.open(readAuth, '.env', env), 'scope_denied');
    expect((await w.authority.audit(TENANT)).at(-1)).toMatchObject({
      event: 'plaintext.read',
      outcome: 'deny',
      paths: ['.env'],
    });

    const intAuth = await use(
      w,
      alice,
      aliceTok,
      act('integrate', ['**'], 'app', TENANT, ['deploy/**'])
    );
    await refused(
      w.authority.advance(intAuth, {
        view: 'main',
        expectedVersion: null,
        revision: 'r1',
        changedPaths: ['src/a.ts', 'deploy/prod.yml'],
      }),
      'scope_denied'
    );
    expect(
      (
        await w.authority.advance(intAuth, {
          view: 'main',
          expectedVersion: null,
          revision: 'r1',
          changedPaths: ['src/a.ts'],
        })
      ).version
    ).toBe(0);
  });

  test('issuance, delegation, dynamic policy updates, held checks, and tickets enforce exclusions', async () => {
    const { w, alice } = await exclusionWorld();
    for (const grants of [
      [grant(['read'])],
      [grant(['read'], ['**'], 'app', ['.env'])],
      [grant(['read'], ['src/auth/a.ts'])],
    ]) {
      await refused(
        issue(w, alice, { tenant: TENANT, kind: 'human', grants }),
        'policy_denied'
      );
    }
    const docs = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [grant(['read'], ['docs/**'])],
    });
    expect(
      (await use(w, alice, docs, act('read', ['docs/a.md']))).allows(
        'docs/a.md'
      )
    ).toBe(true);

    const agent = Identity.create();
    const delegated = await issue(w, alice, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants: [grant(['read'], ['src/**'], 'app', ['src/auth/**'])],
    });
    await refused(
      use(w, agent, delegated, act('read', ['src/auth/login.ts'])),
      'scope_denied'
    );
    expect(
      (await use(w, agent, delegated, act('read', ['src/a.ts']))).allows(
        'src/a.ts'
      )
    ).toBe(true);

    const dyn = await exclusionWorld([
      grant(['read']),
      grant(['execute'], ['**'], 'app', ['deploy/**']),
    ]);
    const held = await use(dyn.w, dyn.alice, dyn.token, act('read', ['**']));
    const execAuth = await use(
      dyn.w,
      dyn.alice,
      dyn.token,
      act('execute', ['**'], 'app', TENANT, ['deploy/**'])
    );
    const ticket = await dyn.w.authority.queue(execAuth);
    await changePolicy(
      dyn.w,
      TENANT,
      dyn.admin,
      0,
      policy(
        [dyn.admin],
        [
          member(dyn.alice, 'human', [
            ALL_BUT_SECRETS,
            grant(['execute'], ['**'], 'app', ['deploy/**']),
          ]),
        ]
      )
    );
    await refused(() => dyn.w.authority.check(held), 'policy_denied');
    await refused(
      use(dyn.w, dyn.alice, dyn.token, act('read', ['.env'])),
      'policy_denied'
    );
    expect(
      (
        await use(
          dyn.w,
          dyn.alice,
          dyn.token,
          act('read', ['**'], 'app', TENANT, ['.env', 'src/auth/**'])
        )
      ).allows('src/a.ts')
    ).toBe(true);

    const redeemed = await dyn.w.authority.redeem(ticket);
    expect(redeemed.except).toEqual(['deploy/**']);
    expect([
      redeemed.allows('src/a.ts'),
      redeemed.allows('deploy/prod.yml'),
    ]).toEqual([true, false]);
  });

  test('exclusion canonicalization omits empty lists, sorts/deduplicates, and rejects invalid patterns', async () => {
    const [empty] = canonicalGrants([
      { repo: 'app', scopes: ['read'], paths: ['**'], except: [] },
    ]);
    expect(Object.keys(empty ?? {})).toEqual(['repo', 'scopes', 'paths']);

    const [sorted] = canonicalGrants([
      {
        repo: 'app',
        scopes: ['read'],
        paths: ['**'],
        except: ['src/auth/**', '.env', '.env'],
      },
    ]);
    expect(sorted?.except).toEqual(['.env', 'src/auth/**']);

    for (const except of [
      ['**'],
      ['../up'],
      ['/abs'],
      ['a/*/b'],
      [7],
      'src/**',
    ]) {
      await refused(
        () =>
          canonicalGrants([
            { repo: 'app', scopes: ['read'], paths: ['**'], except },
          ]),
        'malformed'
      );
    }
    const { w, alice, token } = await exclusionWorld();
    await refused(
      () => use(w, alice, token, act('read', ['**'], 'app', TENANT, ['**'])),
      'malformed'
    );
  });
});
