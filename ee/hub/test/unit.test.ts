import {
  type Action,
  Authority,
  type Grant,
  type IssueRequest,
  proveAction,
  proveIssue,
  proveRevoke,
} from '@thaddeus.run/authority';
import {
  decodeDidKey,
  Identity,
  PublicIdentity,
  ready,
} from '@thaddeus.run/identity';
import { contentKey } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { address, encodeRecord } from '@thaddeus.run/store';
import { CALL_BYTES } from '@thaddeus.run/workspace';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

import {
  anchoredTop,
  type ChangedFile,
  ChangeWindow,
  FILE_LINES,
  itemLines,
  itemOf,
  readParts,
  screenRange,
  WINDOW_LINES,
  windowLabel,
} from '../src/components/change-stream';
import type { HubEnv } from '../src/env';
import { formatBytes, parseBytes } from '../src/lib/bytes';
import { inRequest } from '../src/server/context';
import { rateLimited } from '../src/server/link';
import { withHandles } from '../src/server/orgs';
import { assertSameOrigin, needsSameOrigin } from '../src/server/origin';
import { derivePolicy, samePolicy } from '../src/server/policy';
import { boundedBody, provenHolder } from '../src/server/signed-request';
import { charge, settle } from '../src/server/usage';
import {
  assertWorkspaceMemberCovers,
  DELIVERY_MAX_TTL_MS,
  parseDeliveryBody,
  parseStrictJson,
  validateDeliveryIssueRequest,
} from '../src/trusted/delivery';
import {
  type Fetcher,
  Kms,
  kmsRootKey,
  kmsServiceSigner,
  regionOf,
} from '../src/trusted/kms';
import {
  createServiceRelease,
  existingServiceReleaseTags,
  listServiceReleases,
  parseCreateRelease,
  type ReleaseService,
  signReleaseActorClaim,
  verifyReleaseActorClaim,
  verifyServiceRelease,
} from '../src/trusted/releases';
import { sealedCacheUrl, SealedObjectCache } from '../src/trusted/sealed-cache';
import {
  applyMigrations,
  startPostgres,
  type TestPostgres,
} from './support/postgres';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function failure(work: unknown): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

beforeAll(async () => {
  await ready();
});

describe('KMS signer and root key', () => {
  const SERVICE_ARN =
    'arn:aws:kms:eu-central-1:123456789012:key/11111111-2222-3333-4444-555555555555';
  const ROOT_ARN =
    'arn:aws:kms:eu-central-1:123456789012:key/66666666-7777-8888-9999-000000000000';
  const SPKI_PREFIX = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
  ];

  function fakeKms(key: Identity, keySpec = 'ECC_NIST_EDWARDS25519') {
    const calls: {
      target: string;
      body: Record<string, unknown>;
      signed: boolean;
    }[] = [];
    const sealed = new Map<string, { plaintext: string; ctx: string }>();
    const fetcher: Fetcher = async (request) => {
      const target = (request.headers.get('x-amz-target') ?? '').replace(
        'TrentService.',
        ''
      );
      const body: Record<string, unknown> = await request.json();
      calls.push({
        target,
        body,
        signed: (request.headers.get('authorization') ?? '').startsWith(
          'AWS4-HMAC-SHA256'
        ),
      });
      switch (target) {
        case 'GetPublicKey':
          return Response.json({
            KeySpec: keySpec,
            KeyUsage: 'SIGN_VERIFY',
            PublicKey: b64(
              Uint8Array.from([...SPKI_PREFIX, ...decodeDidKey(key.did)])
            ),
          });
        case 'Sign':
          return Response.json({
            Signature: b64(key.sign(unb64(String(body.Message)))),
          });
        case 'Encrypt': {
          const id = crypto.randomUUID();
          sealed.set(id, {
            plaintext: String(body.Plaintext),
            ctx: JSON.stringify(body.EncryptionContext),
          });
          return Response.json({ CiphertextBlob: btoa(id) });
        }
        case 'Decrypt': {
          const found = sealed.get(atob(String(body.CiphertextBlob)));
          if (found?.ctx !== JSON.stringify(body.EncryptionContext)) {
            return Response.json(
              { __type: 'InvalidCiphertextException', message: '' },
              { status: 400 }
            );
          }
          return Response.json({ Plaintext: found.plaintext });
        }
        default:
          return Response.json({ __type: 'UnknownOperation' }, { status: 400 });
      }
    };
    const kms = new Kms(
      { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' },
      'eu-central-1',
      fetcher
    );
    return { kms, calls };
  }

  test('signs Ed25519, validates key spec, and rejects messages over 4096 bytes', async () => {
    const key = Identity.create();
    const { kms, calls } = fakeKms(key);
    const signer = await kmsServiceSigner(kms, SERVICE_ARN);
    expect(signer.did).toBe(key.did);
    const message = new TextEncoder().encode(
      'thaddeus.authority.credential.v1\nbody'
    );
    const signature = await signer.sign(message);
    expect(PublicIdentity.fromDid(signer.did).verify(message, signature)).toBe(
      true
    );
    expect(calls.every((c) => c.signed)).toBe(true);
    expect(await failure(signer.sign(new Uint8Array(4097)))).toMatch(
      /at most 4096/
    );
    expect(calls.map((c) => c.target)).toEqual(['GetPublicKey', 'Sign']);

    const { kms: badKms } = fakeKms(Identity.create(), 'ECC_NIST_P256');
    expect(await failure(kmsServiceSigner(badKms, SERVICE_ARN))).toMatch(
      /not an Ed25519 signing key/
    );
  });

  test('wraps keys bound to encryption context and validates key ARNs', async () => {
    const { kms, calls } = fakeKms(Identity.create());
    const root = kmsRootKey(kms, ROOT_ARN);
    expect(root.id).toBe(`kms:${ROOT_ARN}`);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const context = new TextEncoder().encode('thaddeus.hub.web-key.v1\0user-1');
    const wrapped = await root.wrap(key, context);
    expect(await root.unwrap(wrapped, context)).toEqual(key);
    expect(calls[0]?.body).toMatchObject({
      KeyId: ROOT_ARN,
      EncryptionContext: { ctx: b64(context) },
    });
    expect(
      await failure(
        root.unwrap(wrapped, new TextEncoder().encode('another context'))
      )
    ).toMatch(/InvalidCiphertextException/);

    expect(regionOf('HUB_ROOT_KMS_KEY_ARN', ROOT_ARN)).toBe('eu-central-1');
    expect(() =>
      regionOf('HUB_ROOT_KMS_KEY_ARN', 'alias/thadhub-root')
    ).toThrow(/exact AWS KMS key ARN/);
  });
});

describe('origin, rate limiting, bytes, and lazy stream settlement', () => {
  test('same-origin check allows safe methods and exact origin, rejects cross-origin POSTs', () => {
    const site = 'https://hub.test';
    const req = (method: string, origin?: string) =>
      new Request(`${site}/api/logout`, {
        method,
        headers: origin === undefined ? {} : { origin },
      });
    expect(() => assertSameOrigin(req('GET'), site)).not.toThrow();
    expect(() => assertSameOrigin(req('HEAD'), site)).not.toThrow();
    expect(() => assertSameOrigin(req('POST', site), site)).not.toThrow();
    for (const bad of [
      undefined,
      'https://evil.test',
      'null',
      'https://hub.test.evil.test',
    ]) {
      expect(() => assertSameOrigin(req('POST', bad), site)).toThrow();
    }
    expect(needsSameOrigin('/api/logout')).toBe(true);
    expect(needsSameOrigin('/api/hub/link/approve')).toBe(true);
    expect(needsSameOrigin('/api/trusted/acme/issue')).toBe(false);
    expect(needsSameOrigin('/api/hub/link/start')).toBe(false);
  });

  test('rateLimited enforces per-address caps, caps stored samples, and evicts idle entries', () => {
    const seen = new Map<string, number[]>();
    for (let i = 0; i < 10; i++) {
      expect(rateLimited(seen, '203.0.113.9', 10, i)).toBe(false);
    }
    for (let i = 10; i < 50; i++) {
      expect(rateLimited(seen, '203.0.113.9', 10, i)).toBe(true);
    }
    expect(seen.get('203.0.113.9')?.length).toBe(10);
    expect(rateLimited(seen, '203.0.113.2', 10, 61_000)).toBe(false);
    expect([...seen.keys()]).toEqual(['203.0.113.2']);
  });

  test('parseBytes and formatBytes handle exact units and reject invalid values', () => {
    expect(parseBytes('1048576')).toBe(1_048_576);
    expect(parseBytes('20MiB')).toBe(20 * 1024 ** 2);
    expect(parseBytes('20GiB')).toBe(20 * 1024 ** 3);
    expect(parseBytes('default')).toBeNull();
    for (const bad of [
      '0',
      '-1',
      '1.5GiB',
      '20GB',
      '',
      ' 1',
      '99999999999GiB',
    ]) {
      expect(parseBytes(bad)).toBeUndefined();
    }
    expect(formatBytes(5 * 1024 ** 3)).toBe('5 GiB');
    expect(formatBytes(1024 ** 2)).toBe('1 MiB');
    expect(formatBytes(1000)).toBe('1000 bytes');
    expect(formatBytes(1)).toBe('1 byte');
  });

  test('settle pulls chunks lazily only as the response body is read', async () => {
    let pulled = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(4096));
          if (pulled === 3) controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
    await inRequest(
      {} as HubEnv,
      ctx,
      new Request('http://hub.test/api/raw/acme/app/a.txt'),
      async () => {
        await charge({
          orgId: 'acme',
          who: 'public',
          group: 'raw',
          limited: false,
        });
        const counted = settle(new Response(source));
        await Bun.sleep(20);
        expect(pulled).toBe(0);
        const reader = counted.body?.getReader();
        if (reader === undefined) throw new Error('the response has no body');
        expect((await reader.read()).value?.byteLength).toBe(4096);
        await Bun.sleep(20);
        expect(pulled).toBe(1);
      }
    );
  });
});

describe('policy derivation and handle masking', () => {
  const all = (repo: string): Grant => ({
    repo,
    scopes: ['edit', 'execute', 'integrate', 'read', 'review'],
    paths: ['**'],
  });
  const read = (repo: string, path: string): Grant => ({
    repo,
    scopes: ['read'],
    paths: [path],
  });

  test('derives canonical multi-key, excluded, and public-reader policies', () => {
    const [a = '', a2 = '', b = '', reader = ''] = Array.from(
      { length: 4 },
      () => Identity.create().did
    );
    const excl: Grant = {
      repo: 'app',
      scopes: ['read'],
      paths: ['**'],
      except: ['.env', 'src/auth/**'],
    };
    const one = derivePolicy([
      { admin: true, grants: [all('app')], dids: [a, a2] },
      { admin: false, grants: [excl], dids: [b] },
      { admin: false, grants: [read('app', 'src/**')], dids: [] },
    ]);
    const two = derivePolicy([
      { admin: false, grants: [excl], dids: [b] },
      { admin: true, grants: [all('app')], dids: [a2, a] },
    ]);
    expect(samePolicy(one, two)).toBe(true);
    expect(one.admins).toEqual([a, a2].sort());
    expect(one.members.map((m) => m.subject)).toEqual([a, a2, b].sort());
    expect(one.members.find((m) => m.subject === b)?.grants).toEqual([excl]);

    const pub = derivePolicy(
      [{ admin: true, grants: [all('app')], dids: [a] }],
      { did: reader, repos: ['site', 'app'] }
    );
    expect(pub.members.find((m) => m.subject === reader)).toEqual({
      subject: reader,
      kind: 'worker',
      grants: [
        { repo: 'app', scopes: ['read'], paths: ['**'] },
        { repo: 'site', scopes: ['read'], paths: ['**'] },
      ],
    });
    const noPub = derivePolicy(
      [{ admin: true, grants: [all('app')], dids: [a] }],
      { did: reader, repos: [] }
    );
    expect(
      samePolicy(
        noPub,
        derivePolicy([{ admin: true, grants: [all('app')], dids: [a] }])
      )
    ).toBe(true);
  });

  test('withHandles rewrites known refusal templates, masks unknown orgs, and matches source wording', () => {
    const id = 'org-0123456789abcdef0123456789abcdef0123';
    const foreign = 'org-fedcba9876543210fedcba9876543210fedc';
    const did = 'did:key:z6MkAxBqkeyin';
    const key = { id: 'key', handle: 'keyring' };
    const inco = { id: 'in', handle: 'inco' };

    const cases: [string, string][] = [
      [
        'this object serves key, not x',
        'this object serves keyring, not another organization',
      ],
      [
        'the credential is for in, not key',
        'the credential is for inco, not keyring',
      ],
      [`${did} holds nothing in key`, `${did} holds nothing in keyring`],
      [`${did} does not administer key`, `${did} does not administer keyring`],
      ['no tenant named in', 'no tenant named inco'],
      ['key already exists', 'keyring already exists'],
      [
        'the consent is for in/web, not key/web',
        'the consent is for inco/web, not keyring/web',
      ],
      [
        'the record at migrate/key/abc/state/1 does not decode',
        'the record at migrate/keyring/abc/state/1 does not decode',
      ],
    ];
    for (const [message, shown] of cases) {
      expect(withHandles(message, [key, inco])).toBe(shown);
    }
    expect(
      withHandles(`the credential is for ${foreign}, not ${id}`, [
        { id, handle: 'acme' },
      ])
    ).toBe('the credential is for another organization, not acme');
    expect(withHandles(`this object serves key, not keyring`, [key])).toBe(
      'this object serves keyring, not another organization'
    );
    expect(
      withHandles(`${did} met ${id} and ${foreign} in key`, [
        { id, handle: 'acme' },
        key,
        inco,
      ])
    ).toBe(`${did} met acme and another organization in key`);

    // Keep source error strings locked to withHandles templates so a rewording
    // never silently leaks a legacy tenant ID.
    const repo = join(import.meta.dir, '../../..');
    const source = (path: string) => readFileSync(join(repo, path), 'utf8');
    const authority = source('packages/authority/src/authority.ts');
    for (const words of [
      '`no tenant named ${tenant}`',
      '`${tenant} already exists`',
      '`${change.admin} does not administer ${change.tenant}`',
      '`${request.principal} holds nothing in ${request.tenant}`',
      '`${did} holds nothing in ${policy.tenant}`',
      '`the credential is for ${claims.tenant}, not ${checked.tenant}`',
    ]) {
      expect(authority).toContain(words);
    }
    expect(source('packages/migrate/src/migrator.ts')).toContain(
      '`the consent is for ${consent.tenant}/${consent.repo}, not ${tenant}/${repo}`'
    );
    expect(source('packages/migrate/src/summary.ts')).toContain(
      '`the record at ${key} does not decode`'
    );
    expect(source('ee/hub/src/trusted/tenant-object.ts')).toContain(
      '`this object serves ${this.#tenant}, not ${tenant}`'
    );
  });
});

describe('signed-request guards', () => {
  test('boundedBody stops streaming early with 413 once the limit is crossed', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 200) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const request = new Request('http://hub.test/put', {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit);
    const refused = await boundedBody(request, 16 * 1024 * 1024).then(
      () => null,
      (error: unknown) => error as { status?: number; code?: string }
    );
    expect(refused).toMatchObject({ status: 413, code: 'too_large' });
    expect(sent).toBeLessThan(20);
  });

  test('provenHolder verifies holder proof, digest, expiry, tenant, service, and clock bounds', async () => {
    const MINUTE = 60_000;
    const START = Date.UTC(2026, 11, 4, 9, 0, 0);
    const TENANT = 'acme';
    const action: Action = {
      scope: 'edit',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
      digest: 'request-1',
    };
    const issueToken = async (issuedAt = START, ttlMs = 15 * MINUTE) => {
      const service = Identity.create();
      const alice = Identity.create();
      let now = issuedAt;
      const authority = await Authority.open({
        backend: new MemoryBackend(),
        signer: service,
        now: () => now,
      });
      const grants = [
        { repo: 'app', scopes: ['edit' as const], paths: ['**'] },
      ];
      await authority.createTenant(TENANT, {
        admins: [alice.did],
        members: [{ subject: alice.did, kind: 'human', grants }],
      });
      const req = {
        service: service.did,
        tenant: TENANT,
        principal: alice.did,
        subject: alice.did,
        kind: 'human' as const,
        grants,
        ttlMs,
      };
      const { token } = await authority.issue(
        req,
        proveIssue(alice, req, { now })
      );
      now = START;
      return { service: service.did, alice, token };
    };

    const { service, alice, token } = await issueToken();
    const validProof = proveAction(alice, token, action, { now: START });
    expect(
      provenHolder({ token, action, proof: validProof }, service, TENANT, START)
        ?.principal
    ).toBe(alice.did);
    // Ahead-of-clock proof stays attributable here; the tenant object checks
    // freshness against its own clock later.
    expect(
      provenHolder(
        {
          token,
          action,
          proof: proveAction(alice, token, action, {
            now: START + 5 * MINUTE + 1,
          }),
        },
        service,
        TENANT,
        START
      )?.principal
    ).toBe(alice.did);
    // Token dated ahead of the Worker's clock also stays attributable here.
    const early = await issueToken(START + 60 * MINUTE);
    expect(
      provenHolder(
        {
          token: early.token,
          action,
          proof: proveAction(early.alice, early.token, action, { now: START }),
        },
        early.service,
        TENANT,
        START
      )?.principal
    ).toBe(early.alice.did);

    // Every forged, wrong-scope, stale, or malformed case returns null.
    expect(
      provenHolder(
        {
          token,
          action,
          proof: proveAction(Identity.create(), token, action, { now: START }),
        },
        service,
        TENANT,
        START
      )
    ).toBeNull();
    expect(
      provenHolder(
        {
          token,
          action,
          proof: proveAction(
            alice,
            token,
            { ...action, digest: 'request-2' },
            { now: START }
          ),
        },
        service,
        TENANT,
        START
      )
    ).toBeNull();
    expect(
      provenHolder(
        { token, action, proof: validProof },
        service,
        'other',
        START
      )
    ).toBeNull();
    expect(
      provenHolder(
        { token, action, proof: validProof },
        Identity.create().did,
        TENANT,
        START
      )
    ).toBeNull();
    expect(
      provenHolder(
        {
          token,
          action,
          proof: proveAction(alice, token, action, { now: START - 6 * MINUTE }),
        },
        service,
        TENANT,
        START
      )
    ).toBeNull();
    expect(
      provenHolder(
        {
          token: 'thc1.x.y',
          action,
          proof: proveAction(alice, 'thc1.x.y', action, { now: START }),
        },
        service,
        TENANT,
        START
      )
    ).toBeNull();

    const expired = await issueToken(START - 20 * MINUTE, 15 * MINUTE);
    expect(
      provenHolder(
        {
          token: expired.token,
          action,
          proof: proveAction(expired.alice, expired.token, action, {
            now: START,
          }),
        },
        expired.service,
        TENANT,
        START
      )
    ).toBeNull();
  });
});

describe('change-stream parsing and ChangeWindow', () => {
  const line = (file: ChangedFile) => `${JSON.stringify(file)}\n`;

  function cut(text: string, size: number): Uint8Array[] {
    const bytes = new TextEncoder().encode(text);
    const out: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += size)
      out.push(bytes.slice(at, at + size));
    return out;
  }

  function chunked(chunks: Uint8Array[]) {
    let sent = 0;
    return {
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[sent];
          if (chunk === undefined) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk);
        },
      }),
      sent: () => sent,
    };
  }

  function windowed(
    options: {
      paths?: string[];
      parts?: { start: number; count: number }[];
      lines?: (path: string) => number;
      budget?: number;
      step?: number;
      cut?: (request: number) => number | undefined;
      extra?: (request: number) => boolean;
      served?: string[];
    } = {}
  ) {
    const paths = options.paths ?? ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const parts = options.parts ?? [
      { start: 0, count: 2 },
      { start: 2, count: 2 },
      { start: 4, count: 1 },
      { start: 5, count: 2 },
    ];
    const requested: number[] = [];
    const ids: string[] = [];
    let screen = (shown: readonly string[]) =>
      shown.length === 0 ? null : { first: 0, last: 0 };
    const win = new ChangeWindow<string>({
      paths,
      parts,
      fetch: (n) => {
        requested.push(n);
        const range = parts[n] ?? { start: 0, count: 0 };
        const sent = (options.served ?? paths)
          .slice(range.start, range.start + range.count)
          .slice(0, options.cut?.(requested.length));
        if (options.extra?.(requested.length) === true) sent.push('x');
        const body = sent
          .map((path) =>
            line({ path, kind: 'modified', binary: false, patch: '' })
          )
          .join('');
        return Promise.resolve(new Response(body));
      },
      parse: (file) => file.path,
      lines: (path) => options.lines?.(path) ?? 1,
      view: {
        append: (items) => ids.push(...items),
        replace: (items) => ids.splice(0, ids.length, ...items),
        onScreen: () => screen(ids),
      },
      changed: () => undefined,
      budget: options.budget,
      step: options.step,
    });
    const holds = (want: string[]) => {
      expect(ids).toEqual(want);
      const { first, end } = win.status();
      expect(ids).toEqual(paths.slice(first, end));
    };
    return {
      win,
      requested,
      ids,
      holds,
      onScreen: (
        next: (
          shown: readonly string[]
        ) => { first: number; last: number } | null
      ) => {
        screen = next;
      },
    };
  }

  async function settled(win: { status(): { reading: boolean } }) {
    for (let i = 0; i < 200 && win.status().reading; i++) await Bun.sleep(1);
    expect(win.status().reading).toBe(false);
  }

  test('readParts streams JSONL across multi-byte chunk boundaries and rejects truncated lines', async () => {
    const sample: ChangedFile[] = [
      {
        path: 'src/a.ts',
        kind: 'modified',
        binary: false,
        patch: 'diff --git a/src/a.ts b/src/a.ts\n-a = 1\n+a = 2 ü 😀\n',
      },
      { path: 'bin.dat', kind: 'added', binary: true, patch: null },
    ];
    const { body, sent } = chunked(cut(sample.map(line).join(''), 7));
    const seen: { file: ChangedFile; sent: number }[] = [];
    await readParts(body, (file) => seen.push({ file, sent: sent() }));
    expect(seen.map((s) => s.file)).toEqual(sample);
    expect(seen[0]?.sent).toBeLessThan(sent());

    const truncated = chunked(cut(sample.map(line).join('').slice(0, -10), 64));
    const got: string[] = [];
    expect(
      await failure(readParts(truncated.body, (file) => got.push(file.path)))
    ).toContain('partway through a line');
    expect(got).toEqual(['src/a.ts']);
  });

  test('window reads ahead, enforces line budget, scrolls back, and jumps cleanly', async () => {
    const paths = 'abcdefghij'.split('');
    const { win, holds, requested, onScreen } = windowed({
      paths,
      parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
      lines: () => 10,
      budget: 40,
      step: 20,
    });
    onScreen((shown) =>
      shown.length === 0
        ? null
        : { first: shown.length - 1, last: shown.length - 1 }
    );
    win.start();
    await settled(win);
    holds(['a', 'b']);
    expect(requested).toEqual([0, 1]);
    win.more();
    win.more();
    await settled(win);
    holds(['c', 'd', 'e', 'f']);

    onScreen(() => ({ first: 0, last: 0 }));
    win.back();
    await settled(win);
    holds(['a', 'b', 'c', 'd']);

    win.jump(9);
    await settled(win);
    holds(['j']);
    win.back();
    await settled(win);
    holds(['i', 'j']);
  });

  test('300 random scroll and jump moves never duplicate paths or exceed budget', async () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const paths = Array.from({ length: 40 }, (_, i) => `f${i}`);
    const parts: { start: number; count: number }[] = [];
    for (let start = 0; start < paths.length; ) {
      const count = Math.min(1 + next(5), paths.length - start);
      parts.push({ start, count });
      start += count;
    }
    const weights = new Map(paths.map((p) => [p, 1 + next(9)]));
    const linesOf = (shown: readonly string[]) =>
      shown.reduce((sum, p) => sum + (weights.get(p) ?? 0), 0);
    const { win, ids, holds, onScreen } = windowed({
      paths,
      parts,
      lines: (path) => weights.get(path) ?? 1,
      budget: 60,
      step: 20,
    });
    let at = 0;
    onScreen((shown) =>
      shown.length === 0
        ? null
        : {
            first: Math.min(at, shown.length - 1),
            last: Math.min(at + 1, shown.length - 1),
          }
    );
    win.start();
    for (let move = 0; move < 300; move++) {
      const kind = next(10);
      if (kind < 4) {
        at = Math.max(0, ids.length - 2);
        win.more();
      } else if (kind < 8) {
        at = 0;
        win.back();
      } else {
        at = 0;
        win.jump(next(paths.length));
      }
      if (next(2) === 0) await settled(win);
      holds([...ids]);
      expect(new Set(ids).size).toBe(ids.length);
      expect(linesOf(ids)).toBeLessThanOrEqual(60 + 3 * 9);
    }
    await settled(win);
    expect(win.status().failed).toBeNull();
  });

  test('window recovers via retry on short or extra-record parts and stops on mismatched paths', async () => {
    const short = windowed({ cut: (req) => (req === 1 ? 1 : undefined) });
    short.win.start();
    await settled(short.win);
    expect(short.win.status().failed).toContain('did not load in full');
    short.win.retry();
    await settled(short.win);
    short.holds(['a', 'b']);
    expect(short.win.status().failed).toBeNull();

    const extra = windowed({
      paths: ['a', 'b'],
      parts: [{ start: 0, count: 2 }],
      extra: (req) => req === 1,
    });
    extra.win.start();
    await settled(extra.win);
    expect(extra.win.status().failed).toContain('no longer matches the page');
    extra.win.retry();
    await settled(extra.win);
    expect(extra.requested).toEqual([0, 0]);
    expect(extra.win.status().failed).toBeNull();

    const mismatched = windowed({
      served: ['a', 'b', 'x', 'd', 'e', 'f', 'g'],
    });
    mismatched.win.start();
    await settled(mismatched.win);
    mismatched.win.more();
    await settled(mismatched.win);
    expect(mismatched.win.status().failed).toContain(
      'no longer matches the page'
    );
  });

  test('screen range, anchor math, labels, line weights, and parser fallbacks', () => {
    const tops = [0, 100, 250, 600];
    expect(screenRange(tops, 0, 200)).toEqual({ first: 0, last: 1 });
    expect(screenRange([], 0, 200)).toBeNull();
    expect(anchoredTop({ top: 70, scrollTop: 100 }, 1_030)).toBe(1_060);
    expect(windowLabel(1_200, 1_450, 2_000)).toBe(
      'files 1,201 to 1,450 of 2,000'
    );
    expect(windowLabel(0, 1, 3)).toBe('file 1 of 3');
    expect(WINDOW_LINES).toBe(300_000);

    const diff = itemOf(
      {
        path: 'x.ts',
        kind: 'modified',
        binary: false,
        patch:
          'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n',
      },
      'acme/app@2'
    );
    expect(itemLines(diff)).toBe(2 + FILE_LINES);
    expect(
      itemOf(
        { path: 'odd.ts', kind: 'modified', binary: false, patch: 'bad' },
        'acme/app@2',
        () => {
          throw new Error('boom');
        }
      )
    ).toMatchObject({
      type: 'file',
      file: { contents: 'Could not show this patch, modified' },
    });
    expect(
      itemOf(
        { path: 'b.dat', kind: 'added', binary: true, patch: null },
        'acme/app@2'
      )
    ).toMatchObject({ type: 'file', file: { contents: 'Binary file, added' } });
  });
});

describe('tenant-id SQL migration', () => {
  let pg: TestPostgres;
  let sql: postgres.Sql;

  const rows = async (query: PromiseLike<readonly postgres.Row[]>) => [
    ...(await query),
  ];
  const codeOf = async (query: PromiseLike<unknown>) => {
    try {
      await query;
      return 'ok';
    } catch (error) {
      return String((error as { code?: unknown }).code ?? error);
    }
  };

  afterAll(async () => {
    await sql?.end();
    await pg?.stop();
  }, 30_000);

  test('upgrades 0001 schema, preserves joins, cleans orphan credentials, enforces FKs and cascades', async () => {
    pg = await startPostgres({ through: '0001_repository_cutover' });
    sql = postgres(pg.url, { max: 1, onnotice: () => undefined });
    await sql`insert into "user" (id, name, email) values ('u1', 'Alice', 'alice@hub.test')`;
    await sql`insert into organization (handle, name, created_by) values ('acme', 'Acme', 'u1')`;
    await sql`insert into member (org, user_id, admin, grants) values ('acme', 'u1', true, '[]'::jsonb)`;
    await sql`insert into repository (org, name, source_server, source_repo, created_by, cutover_at)
      values ('acme', 'web', 'https://keyless.test', 'acme/web', 'u1', now())`;
    await sql`insert into session_credential (session_id, org, token, expires_at)
      values ('s1', 'acme', 'kept', now() + interval '1 hour'),
             ('s1', 'gone', 'orphan', now() + interval '1 hour')`;

    await applyMigrations(pg.url);

    expect(await rows(sql`select id, handle from organization`)).toEqual([
      { id: 'acme', handle: 'acme' },
    ]);
    expect(await rows(sql`select token from session_credential`)).toEqual([
      { token: 'kept' },
    ]);
    expect(await rows(sql`select name, public_at from repository`)).toEqual([
      { name: 'web', public_at: null },
    ]);

    expect(
      await codeOf(sql`insert into organization (id, handle, name, created_by)
        values ('org-other', 'acme', 'Other', 'u1')`)
    ).toBe('23505');
    expect(
      await codeOf(sql`insert into public_reader (org, did, wrapped, root_key_id)
        values ('nobody', 'did:key:x', ''::bytea, 'local')`)
    ).toBe('23503');
    await sql`insert into organization (id, handle, name, created_by) values ('org-beta', 'beta', 'Beta', 'u1')`;
    // Foreign keys target org ID, not handle.
    expect(
      await codeOf(sql`insert into member (org, user_id) values ('beta', 'u1')`)
    ).toBe('23503');
    expect(
      await codeOf(
        sql`insert into member (org, user_id) values ('org-beta', 'u1')`
      )
    ).toBe('ok');

    await sql`insert into retired_handle (handle, org) values ('acme-old', 'acme')`;
    await sql`delete from organization where id = 'acme'`;
    const [left] = await sql<{ n: number }[]>`
      select (select count(*) from member where org = 'acme')
           + (select count(*) from repository where org = 'acme')
           + (select count(*) from session_credential where org = 'acme')
           + (select count(*) from retired_handle where org = 'acme') as n`;
    expect(Number(left?.n)).toBe(0);
  }, 120_000);

  test('fails cleanly under a table lock timeout and succeeds once released', async () => {
    const busy = await startPostgres({ through: '0001_repository_cutover' });
    const holder = postgres(busy.url, { max: 1, onnotice: () => undefined });
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const holding = holder.begin(async (tx) => {
      await tx`lock table organization in access share mode`;
      locked();
      await released;
    });
    try {
      await isLocked;
      const outcome = await applyMigrations(busy.url).then(
        () => 'applied',
        (error: unknown) => {
          const e = error as { code?: unknown; cause?: { code?: unknown } };
          return String(e.code ?? e.cause?.code ?? error);
        }
      );
      expect(outcome).toBe('55P03');
      release();
      await holding;
      await applyMigrations(busy.url);
    } finally {
      release();
      await holding.catch(() => undefined);
      await holder.end();
      await busy.stop();
    }
  }, 120_000);
});

describe('service release records', () => {
  test('parseCreateRelease validates boundaries and rejects malformed fields', () => {
    const hex = 'a'.repeat(64);
    const base = {
      tag: 'v1.0.0',
      head: hex,
      revision: 'rev-1',
      policyVersion: 2,
      attempt: 'att-1',
      notes: 'Release notes',
      artifacts: [
        {
          name: 'app.tar.gz',
          uri: 'https://downloads.example/app.tar.gz',
          sha256: hex,
          size: 128,
          mediaType: 'application/gzip',
        },
      ],
    };
    expect(parseCreateRelease(base)).toMatchObject({
      tag: 'v1.0.0',
      view: 'main',
      policyVersion: 2,
    });
    for (const bad of [
      { ...base, tag: '' },
      { ...base, tag: '..' },
      { ...base, tag: ' v1 ' },
      { ...base, tag: 'v1\n2' },
      { ...base, tag: '\ud800' },
      { ...base, head: 'short' },
      { ...base, policyVersion: -1 },
      { ...base, attempt: '' },
      { ...base, notes: '' },
      { ...base, artifacts: [{ ...base.artifacts[0], sha256: 'bad' }] },
      { ...base, artifacts: [{ ...base.artifacts[0], size: -1 }] },
      {
        ...base,
        actorClaims: [{ did: 'not-a-did', signature: 'a'.repeat(86) }],
      },
    ]) {
      expect(() => parseCreateRelease(bad)).toThrow();
    }
  });

  test('verifyServiceRelease checks signatures, >4096-byte prehash payloads, and optional actor claims', async () => {
    await ready();
    const service = Identity.create();
    const actor = Identity.create();
    const backend = new MemoryBackend();
    const authority = await Authority.open({ backend, signer: service });
    const grants = [
      { repo: 'app', scopes: ['execute', 'integrate'] as const, paths: ['**'] },
    ];
    await authority.createTenant('acme', {
      admins: [actor.did],
      members: [{ subject: actor.did, kind: 'human', grants: [...grants] }],
    });
    const req = {
      service: service.did,
      tenant: 'acme',
      principal: actor.did,
      subject: actor.did,
      kind: 'human' as const,
      grants: [...grants],
    };
    const { token } = await authority.issue(req, proveIssue(actor, req));
    const authOf = (scope: 'execute' | 'integrate') => {
      const action = { scope, tenant: 'acme', repo: 'app', paths: ['**'] };
      return authority.authorize(
        token,
        action,
        proveAction(actor, token, action)
      );
    };
    const head0 = await authority.advance(await authOf('integrate'), {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-0',
      changedPaths: ['a.ts'],
    });
    const check = await authority.recordCheck(
      await authOf('execute'),
      { view: 'main', base: head0.id, revision: 'rev-1', paths: ['a.ts'] },
      { name: 'test', outcome: 'pass' }
    );
    const head1 = await authority.land(await authOf('integrate'), {
      view: 'main',
      attempt: 'land-1',
      base: head0.id,
      revision: 'rev-1',
      changedPaths: ['a.ts'],
      evidence: [check.id],
    });
    const longNotes = 'N'.repeat(5000);
    const content = {
      tenant: 'acme',
      repo: 'app',
      tag: 'v1.0.0',
      view: 'main',
      version: head1.version,
      head: head1.id,
      revision: head1.revision,
      policyVersion: 0,
      evidence: [check.id],
      notes: longNotes,
      artifacts: [],
    };
    const claim = signReleaseActorClaim(actor, content);
    expect(verifyReleaseActorClaim(content, claim)).toBe(true);
    expect(verifyReleaseActorClaim({ ...content, tag: 'v2' }, claim)).toBe(
      false
    );

    const migrator = {
      served: () => Promise.resolve(1),
      whileServed: <T>(
        _t: string,
        _r: string,
        _seq: number,
        work: () => Promise<T>
      ) => work(),
    } as never;
    const { release, created } = await createServiceRelease(
      {
        authority,
        backend,
        migrator,
        signer: service,
        now: () => 1_700_000_000_000,
      },
      await authOf('integrate'),
      {
        tag: 'v1.0.0',
        head: head1.id,
        revision: head1.revision,
        policyVersion: 0,
        notes: longNotes,
        artifacts: [],
        attempt: 'rel-1',
        actorClaims: [claim],
      }
    );
    expect(created).toBe(true);
    expect(
      verifyServiceRelease(release, service.did, {
        tenant: 'acme',
        repo: 'app',
        tag: 'v1.0.0',
      })
    ).toBe(true);
    expect(
      verifyServiceRelease({ ...release, notes: 'tampered' }, service.did)
    ).toBe(false);
    expect(
      verifyServiceRelease(release, service.did, {
        tenant: 'acme',
        repo: 'app',
        tag: 'other',
      })
    ).toBe(false);
    expect(verifyServiceRelease(release, actor.did)).toBe(false);

    // Concurrent calls reusing one attempt for two different tags write at most one tag.
    const [a1, a2] = await Promise.all([
      authOf('integrate'),
      authOf('integrate'),
    ]);
    const raced = await Promise.allSettled([
      createServiceRelease(
        {
          authority,
          backend,
          migrator,
          signer: service,
          now: () => 1_700_000_000_001,
        },
        a1,
        {
          tag: 'v-race-a',
          head: head1.id,
          revision: head1.revision,
          policyVersion: 0,
          notes: null,
          artifacts: [],
          attempt: 'rel-race',
        }
      ),
      createServiceRelease(
        {
          authority,
          backend,
          migrator,
          signer: service,
          now: () => 1_700_000_000_001,
        },
        a2,
        {
          tag: 'v-race-b',
          head: head1.id,
          revision: head1.revision,
          policyVersion: 0,
          notes: null,
          artifacts: [],
          attempt: 'rel-race',
        }
      ),
    ]);
    expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = raced.find((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: 'attempt_reused',
    });
  });

  test('listServiceReleases returns compact paginated summaries, guards competing attempt recovery, and serializes commits with revocation', async () => {
    await ready();
    const service = Identity.create();
    const alice = Identity.create();
    const bob = Identity.create();
    const backend = new MemoryBackend();
    const authority = await Authority.open({ backend, signer: service });
    const grants = [
      {
        repo: 'app',
        scopes: ['read', 'execute', 'integrate'] as const,
        paths: ['**'],
      },
    ];
    await authority.createTenant('acme', {
      admins: [alice.did],
      members: [
        { subject: alice.did, kind: 'human', grants: [...grants] },
        { subject: bob.did, kind: 'human', grants: [...grants] },
      ],
    });
    const issueFor = async (who: Identity) => {
      const req = {
        service: service.did,
        tenant: 'acme',
        principal: who.did,
        subject: who.did,
        kind: 'human' as const,
        grants: [...grants],
      };
      return (await authority.issue(req, proveIssue(who, req))).token;
    };
    const [aliceToken, bobToken] = await Promise.all([
      issueFor(alice),
      issueFor(bob),
    ]);
    const authOf = (
      who: Identity,
      token: string,
      scope: 'read' | 'execute' | 'integrate'
    ) => {
      const action = { scope, tenant: 'acme', repo: 'app', paths: ['**'] };
      return authority.authorize(
        token,
        action,
        proveAction(who, token, action)
      );
    };
    const head0 = await authority.advance(
      await authOf(alice, aliceToken, 'integrate'),
      {
        view: 'main',
        expectedVersion: null,
        revision: 'rev-0',
        changedPaths: ['a.ts'],
      }
    );
    const check = await authority.recordCheck(
      await authOf(alice, aliceToken, 'execute'),
      { view: 'main', base: head0.id, revision: 'rev-1', paths: ['a.ts'] },
      { name: 'test', outcome: 'pass' }
    );
    const head1 = await authority.land(
      await authOf(alice, aliceToken, 'integrate'),
      {
        view: 'main',
        attempt: 'land-1',
        base: head0.id,
        revision: 'rev-1',
        changedPaths: ['a.ts'],
        evidence: [check.id],
      }
    );
    const migrator = {
      served: () => Promise.resolve(1),
      whileServed: <T>(
        _t: string,
        _r: string,
        _seq: number,
        work: () => Promise<T>
      ) => work(),
    } as never;
    const baseSvc = {
      authority,
      backend,
      migrator,
      signer: service,
      now: () => 1_700_000_000_000,
    };
    const artifact = {
      name: 'app.tar.gz',
      uri: 'https://downloads.example/app.tar.gz',
      sha256: 'a'.repeat(64),
      size: 64,
      mediaType: 'application/gzip',
    };
    for (const [i, tag] of (['v001', 'v002', 'v003'] as const).entries()) {
      await createServiceRelease(
        { ...baseSvc, now: () => 1_700_000_000_000 + i },
        await authOf(alice, aliceToken, 'integrate'),
        {
          tag,
          head: head1.id,
          revision: head1.revision,
          policyVersion: 0,
          notes: 'N'.repeat(5000),
          artifacts: [artifact],
          attempt: `att-${tag}`,
        }
      );
    }

    // Compact summary pagination returns every tag without payload fields.
    const readAuth = await authOf(alice, aliceToken, 'read');
    const page1 = await listServiceReleases(baseSvc, readAuth, { limit: 2 });
    expect(page1.releases.map((r) => r.tag)).toEqual(['v002', 'v001']);
    expect(page1.next).toBe('v002');
    const first = page1.releases[0];
    expect(first?.state).toBe('verified');
    if (first?.state === 'verified') {
      expect(Object.keys(first.release).sort()).toEqual([
        'at',
        'id',
        'service',
        'version',
        'view',
      ]);
    }
    const page2 = await listServiceReleases(baseSvc, readAuth, {
      after: page1.next ?? undefined,
      limit: 2,
    });
    expect(page2.releases.map((r) => r.tag)).toEqual(['v003']);
    expect(page2.next).toBeNull();
    expect(
      await existingServiceReleaseTags(baseSvc, readAuth, ['v001', 'v999'])
    ).toEqual(['v001']);

    const wrapPutIf = (
      putIf: MemoryBackend['putIf']
    ): ReleaseService['backend'] => ({
      get: (key) => backend.get(key),
      put: (key, bytes) => backend.put(key, bytes),
      delete: (key) => backend.delete(key),
      list: (prefix) => backend.list(prefix),
      openScan: (prefix) => backend.openScan(prefix),
      getVersioned: (key) => backend.getVersioned(key),
      putIf,
      conditionalWrites: backend.conditionalWrites,
    });

    // Competing tag recovery: A reserves attempt, tag write fails, B creates
    // the tag, A retries -> must fail with `exists`, never return B's release.
    let failTagOnce = true;
    const flakyBackend = wrapPutIf(async (key, bytes, cond) => {
      if (failTagOnce && key.endsWith('/release/tag/v-comp')) {
        failTagOnce = false;
        throw new Error('injected tag write failure');
      }
      return backend.putIf(key, bytes, cond);
    });
    const rejectedCode = async (work: Promise<unknown>): Promise<unknown> => {
      try {
        await work;
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? String(error);
      }
    };
    const reqA = {
      tag: 'v-comp',
      head: head1.id,
      revision: head1.revision,
      policyVersion: 0,
      notes: 'Alice notes',
      artifacts: [],
      attempt: 'att-comp-a',
    };
    expect(
      await failure(
        createServiceRelease(
          { ...baseSvc, backend: flakyBackend },
          await authOf(alice, aliceToken, 'integrate'),
          reqA
        )
      )
    ).toBe('injected tag write failure');
    await createServiceRelease(
      baseSvc,
      await authOf(bob, bobToken, 'integrate'),
      { ...reqA, notes: 'Bob notes', attempt: 'att-comp-b' }
    );
    expect(
      await rejectedCode(
        createServiceRelease(
          baseSvc,
          await authOf(alice, aliceToken, 'integrate'),
          reqA
        )
      )
    ).toBe('exists');

    // Revocation coordinates with in-flight commits via authority.whileAuthorized.
    const entered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    let revokeSettled = false;
    const pausedBackend = wrapPutIf(async (key, bytes, cond) => {
      if (key.endsWith('/release/tag/v-rev-inflight')) {
        entered.resolve();
        await releaseWrite.promise;
      }
      return backend.putIf(key, bytes, cond);
    });
    const bobAuth1 = await authOf(bob, bobToken, 'integrate');
    const bobAuth2 = await authOf(bob, bobToken, 'integrate');
    const inflight = createServiceRelease(
      { ...baseSvc, backend: pausedBackend },
      bobAuth1,
      {
        tag: 'v-rev-inflight',
        head: head1.id,
        revision: head1.revision,
        policyVersion: 0,
        notes: null,
        artifacts: [],
        attempt: 'att-rev-1',
      }
    );
    await entered.promise;
    const revokeReq = {
      tenant: 'acme',
      service: service.did,
      actor: alice.did,
      target: { did: bob.did },
    };
    const revoking = authority
      .revoke(revokeReq, proveRevoke(alice, revokeReq))
      .then(() => {
        revokeSettled = true;
      });
    await new Promise((r) => setTimeout(r, 20));
    expect(revokeSettled).toBe(false);
    releaseWrite.resolve();
    expect((await inflight).created).toBe(true);
    await revoking;
    expect(
      await rejectedCode(
        createServiceRelease(baseSvc, bobAuth2, {
          tag: 'v-rev-after',
          head: head1.id,
          revision: head1.revision,
          policyVersion: 0,
          notes: null,
          artifacts: [],
          attempt: 'att-rev-2',
        })
      )
    ).toBe('revoked');
    expect(
      await existingServiceReleaseTags(baseSvc, readAuth, ['v-rev-after'])
    ).toEqual([]);
  });
});

describe('THA-121: delivery request parsing, scope validation and sealed-object cache', () => {
  test('rejects malformed delivery requests, oversized batches, non-read scopes and TTLs over 5m', async () => {
    await ready();
    const svc = Identity.create().did;
    const member = Identity.create().did;
    const holder = Identity.create().did;
    const enc = (s: string) => new TextEncoder().encode(s);
    const badJson: [string, Uint8Array][] = [
      ['dup-key', enc('{"a":1,"a":2}')],
      ['negative', enc('{"a":-1}')],
      ['float', enc('{"a":1.5}')],
      ['surrogate', enc('{"a":"\\ud800"}')],
      ['bad-utf8', new Uint8Array([0xff, 0xfe])],
    ];
    const failedJson: string[] = [];
    for (const [label, bytes] of badJson) {
      try {
        parseStrictJson(bytes);
        failedJson.push(label);
      } catch {
        // expected
      }
    }
    expect(failedJson).toEqual([]);

    const validManifest = {
      tenant: 'acme',
      repo: 'web',
      at: ['view', 'main', 1],
      paths: ['a.ts', 'b.ts'],
    };
    expect(parseDeliveryBody(validManifest, false).paths).toEqual([
      'a.ts',
      'b.ts',
    ]);
    const badBodies: [string, unknown, boolean, string][] = [
      [
        'unsorted',
        { ...validManifest, paths: ['b.ts', 'a.ts'] },
        false,
        'malformed',
      ],
      ['extra-field', { ...validManifest, extra: 1 }, false, 'malformed'],
      [
        'bad-pin',
        { ...validManifest, at: ['view', 'main', null] },
        false,
        'malformed',
      ],
      [
        'over-8m',
        {
          ...validManifest,
          id: 'a'.repeat(64),
          want: [[0, 0, CALL_BYTES + 1]],
        },
        true,
        'too_large',
      ],
    ];
    const failedBodies: string[] = [];
    for (const [label, body, objects, expected] of badBodies) {
      try {
        parseDeliveryBody(body, objects);
        failedBodies.push(`${label}: did not throw`);
      } catch (error) {
        if ((error as { code?: string }).code !== expected) {
          failedBodies.push(
            `${label}: got ${(error as { code?: string }).code}`
          );
        }
      }
    }
    expect(failedBodies).toEqual([]);

    const baseIssue = {
      service: svc,
      tenant: 'acme',
      principal: member,
      subject: holder,
      kind: 'agent' as const,
      grants: [{ repo: 'web', scopes: ['read' as const], paths: ['src/**'] }],
      ttlMs: DELIVERY_MAX_TTL_MS,
    };
    expect(
      validateDeliveryIssueRequest(baseIssue, {
        service: svc,
        tenant: 'acme',
        repo: 'web',
      }).ttlMs
    ).toBe(DELIVERY_MAX_TTL_MS);

    const badIssues: [string, IssueRequest][] = [
      ['ttl-over-max', { ...baseIssue, ttlMs: DELIVERY_MAX_TTL_MS + 1 }],
      ['ttl-zero', { ...baseIssue, ttlMs: 0 }],
      ['service-subject', { ...baseIssue, subject: svc }],
      ['wrong-tenant', { ...baseIssue, tenant: 'other' }],
      [
        'edit-scope',
        {
          ...baseIssue,
          grants: [
            {
              repo: 'web',
              scopes: ['read', 'edit'],
              paths: ['src/**'],
            },
          ],
        },
      ],
      [
        'other-repo',
        {
          ...baseIssue,
          grants: [{ repo: 'other', scopes: ['read'], paths: ['src/**'] }],
        },
      ],
    ];
    const failedIssues: string[] = [];
    for (const [label, req] of badIssues) {
      try {
        validateDeliveryIssueRequest(req, {
          service: svc,
          tenant: 'acme',
          repo: 'web',
        });
        failedIssues.push(label);
      } catch {
        // expected
      }
    }
    expect(failedIssues).toEqual([]);

    const wsMember = {
      did: holder,
      scopes: ['read'] as const,
      paths: ['src/**'],
      except: ['src/secret.ts'],
    };
    expect(() =>
      assertWorkspaceMemberCovers(wsMember, ['src/**'], ['src/secret.ts'])
    ).not.toThrow();
    expect(() =>
      assertWorkspaceMemberCovers(wsMember, ['src/**'], [])
    ).toThrow();
    expect(() =>
      assertWorkspaceMemberCovers(wsMember, ['docs/**'], [])
    ).toThrow();
  });

  test('caches only verified immutable sealed objects under opaque keys and handles cache/origin faults', async () => {
    await ready();
    const svc = Identity.create().did;
    const store = new Map<string, Uint8Array>();
    const openKey = () =>
      crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
    const cache = new SealedObjectCache({
      serviceDid: svc,
      tenant: 'acme',
      openKey,
      openCache: () =>
        Promise.resolve({
          match(req: Request) {
            const found = store.get(req.url);
            return Promise.resolve(
              found === undefined ? undefined : new Response(found.slice())
            );
          },
          async put(req: Request, res: Response) {
            store.set(req.url, new Uint8Array(await res.arrayBuffer()));
          },
          delete(req: Request) {
            return Promise.resolve(store.delete(req.url));
          },
        }),
    });

    const payload = new TextEncoder().encode('sealed-plaintext-sample');
    const cid = address(payload);
    const key = contentKey('acme', 'web', {
      path: 'src/app.ts',
      contentId: cid,
    });
    const record = encodeRecord({
      v: 1,
      path: 'src/app.ts',
      contentId: cid,
      size: payload.byteLength,
      sealed: {
        v: 1,
        alg: 'xchacha20poly1305',
        keyVersion: 1,
        nonce: new Uint8Array(24).fill(7),
        ciphertext: new Uint8Array(32).fill(9),
      },
    });
    const urlA = sealedCacheUrl(svc, 'acme', 1, key, 'obj-1');
    expect(urlA).not.toBe(sealedCacheUrl(svc, 'globex', 1, key, 'obj-1'));
    expect(urlA).not.toContain('acme');
    expect(urlA).not.toContain('src/app.ts');
    expect(urlA).not.toContain(cid);

    let originReads = 0;
    const loadOrigin = () => {
      originReads += 1;
      return Promise.resolve(record);
    };

    const read = (objectId: string, generation = 1) =>
      cache.runScope(generation, () => cache.read(key, objectId, loadOrigin));
    // Non-delivery reads, mutable records, revisions and foreign keys bypass the cache.
    expect(await cache.read(key, 'obj-1', loadOrigin)).toEqual(record);
    for (const other of [
      'authority/policy/acme/0',
      'authority/head/acme/web/main',
      key.replace('acme', 'globex'),
      key.replace('/content/', '/revision/'),
    ]) {
      await cache.runScope(1, () => cache.read(other, 'obj-1', loadOrigin));
    }
    expect(store.size).toBe(0);
    originReads = 0;
    expect(await read('obj-1')).toEqual(record);
    const frame = store.get(urlA);
    if (frame === undefined) throw new Error('cache did not fill');
    const cached = new TextDecoder().decode(frame);
    expect(cached).not.toContain('src/app.ts');
    expect(cached).not.toContain(cid);
    expect(await read('obj-1')).toEqual(record);
    expect(originReads).toBe(1);

    // Replacing an object or re-importing the repo changes the cache partition.
    expect(await read('obj-2')).toEqual(record);
    expect(await read('obj-1', 2)).toEqual(record);
    expect(originReads).toBe(3);
    store.set(sealedCacheUrl(svc, 'acme', 2, key, 'obj-1'), frame);
    expect(await read('obj-1', 2)).toEqual(record);
    expect(originReads).toBe(4);

    cache.testControl('fail-put');
    expect(await read('obj-3')).toEqual(record);
    expect(await read('obj-3')).toEqual(record);
    expect(originReads).toBe(6);
    const outage = new Error('origin unavailable');
    const result = await cache
      .runScope(1, () => cache.read(key, 'obj-4', () => Promise.reject(outage)))
      .catch((error: unknown) => error);
    expect(result).toBe(outage);
  });
});

// Real AWS KMS check, run manually with HUB_KMS_LIVE=1 and deploy env loaded.
describe.if(process.env.HUB_KMS_LIVE === '1')('KMS against AWS', () => {
  const kms = () =>
    new Kms(
      {
        accessKeyId: process.env.HUB_AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.HUB_AWS_SECRET_ACCESS_KEY ?? '',
      },
      regionOf(
        'HUB_SERVICE_KMS_KEY_ARN',
        process.env.HUB_SERVICE_KMS_KEY_ARN ?? ''
      )
    );

  test('the service key signs and wraps/unwraps under one context only', async () => {
    const signer = await kmsServiceSigner(
      kms(),
      process.env.HUB_SERVICE_KMS_KEY_ARN ?? ''
    );
    const message = new TextEncoder().encode('thadhub live check');
    const signature = await signer.sign(message);
    expect(PublicIdentity.fromDid(signer.did).verify(message, signature)).toBe(
      true
    );
    const root = kmsRootKey(kms(), process.env.HUB_ROOT_KMS_KEY_ARN ?? '');
    const key = crypto.getRandomValues(new Uint8Array(32));
    const context = new TextEncoder().encode('thadhub live check');
    const wrapped = await root.wrap(key, context);
    expect(await root.unwrap(wrapped, context)).toEqual(key);
    expect(
      await failure(root.unwrap(wrapped, new TextEncoder().encode('other')))
    ).toMatch(/InvalidCiphertextException/);
  });
});
