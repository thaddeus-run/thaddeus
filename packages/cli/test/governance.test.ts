import { Client } from '@thaddeus.run/client';
import { ready } from '@thaddeus.run/identity';
import { type HeadRecordWire, signOp } from '@thaddeus.run/log';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import { ReviewLog, signVeto, VetoLog } from '@thaddeus.run/review';
import { createServer } from '@thaddeus.run/server';
import { encodeRecord, scoped } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadIdentity } from '../src/identity';
import { run } from '../src/run';
import { loadConfig, saveConfig, storePath } from '../src/workcopy';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-governance-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function serverFixture() {
  const backend = new MemoryBackend();
  const srv = createServer({ backend });
  const fetchImpl = srv.fetch.bind(srv);
  const env = (cwd: string, home: string, out: string[] = []) => ({
    cwd,
    home,
    fetchImpl,
    out: (l: string) => out.push(l),
  });
  const initHome = async (label: string) => {
    const home = mkdtempSync(join(tmp, `${label}-`));
    expect(await run(['identity', 'init'], env(home, home))).toBe(0);
    return home;
  };
  return { backend, srv, fetchImpl, env, initHome };
}

describe('grants and rate caps', () => {
  test('scoped grant, owner handoff, out-of-scope rejection, and revoke rotation', async () => {
    const { fetchImpl, env, initHome } = serverFixture();
    const ownerHome = await initHome('g-owner');
    const mateHome = await initHome('g-mate');
    const mateDid = loadIdentity(mateHome).did;
    const ownerWc = mkdtempSync(join(tmp, 'g-owc-'));
    const mateWc = mkdtempSync(join(tmp, 'g-mwc-'));

    await run(['create', 'http://t', 'proj'], env(ownerHome, ownerHome));
    await run(['clone', 'http://t', 'proj', ownerWc], env(ownerWc, ownerHome));
    mkdirSync(join(ownerWc, 'src'), { recursive: true });
    writeFileSync(join(ownerWc, 'src', 'secret.rs'), 'fn secret() {}\n');
    expect(await run(['push', '-m', 'seed'], env(ownerWc, ownerHome))).toBe(0);

    const out: string[] = [];
    expect(
      await run(
        ['grant', mateDid, '--paths', 'src/**'],
        env(ownerWc, ownerHome, out)
      )
    ).toBe(0);
    await run(['clone', 'http://t', 'proj', mateWc], env(mateWc, mateHome));
    expect(readFileSync(join(mateWc, 'src', 'secret.rs'), 'utf8')).toBe(
      'fn secret() {}\n'
    );

    writeFileSync(join(mateWc, 'src', 'x.rs'), 'fn x() {}');
    out.length = 0;
    expect(await run(['push'], env(mateWc, mateHome, out))).toBe(1);
    expect(out.join('\n')).toContain('owner signature required');

    const ownerClient = new Client(
      'http://t',
      loadIdentity(ownerHome),
      fetchImpl
    );
    let mateLocal = await new Platform().openDurable(
      'proj',
      new FileBackend(join(mateWc, '.thaddeus', 'store'))
    );
    expect(
      await ownerClient.land('proj', mateLocal, mateLocal.log.heads('main'))
    ).toMatchObject({ landed: true });

    // Out-of-scope edit is rejected by policy when the owner attempts to land it.
    writeFileSync(join(mateWc, 'readme.md'), 'hi');
    expect(await run(['push'], env(mateWc, mateHome))).toBe(1);
    mateLocal = await new Platform().openDurable(
      'proj',
      new FileBackend(join(mateWc, '.thaddeus', 'store'))
    );
    const denied = await ownerClient.land(
      'proj',
      mateLocal,
      mateLocal.log.heads('main')
    );
    expect(denied).toMatchObject({ landed: false });
    expect(denied.reason).toContain('scope');

    out.length = 0;
    await run(['grants'], env(ownerWc, ownerHome, out));
    expect(out.join('\n')).toContain(mateDid);
    out.length = 0;
    expect(await run(['revoke', mateDid], env(ownerWc, ownerHome, out))).toBe(
      0
    );
    expect(out.join('\n')).toContain('rotated');

    const reclone = mkdtempSync(join(tmp, 'g-reclone-'));
    expect(
      await run(['clone', 'http://t', 'proj', reclone], env(reclone, mateHome))
    ).toBe(0);
    expect(existsSync(join(reclone, 'src', 'secret.rs'))).toBe(false);
    writeFileSync(join(mateWc, 'src', 'z.rs'), 'fn z() {}');
    out.length = 0;
    expect(await run(['push'], env(mateWc, mateHome, out))).toBe(1);
    expect(out.join('\n').toLowerCase()).toContain('not authorized');
  });

  test('hourly rate cap rejects invalid or blank values and blocks landing beyond the window', async () => {
    const { fetchImpl, env, initHome } = serverFixture();
    const ownerHome = await initHome('r-owner');
    const mateHome = await initHome('r-mate');
    const mateDid = loadIdentity(mateHome).did;
    const ownerWc = mkdtempSync(join(tmp, 'r-owc-'));
    const mateWc = mkdtempSync(join(tmp, 'r-mwc-'));

    await run(['create', 'http://t', 'proj2'], env(ownerHome, ownerHome));
    await run(['clone', 'http://t', 'proj2', ownerWc], env(ownerWc, ownerHome));
    mkdirSync(join(ownerWc, 'src'), { recursive: true });
    writeFileSync(join(ownerWc, 'src', 'seed.rs'), 'fn seed() {}\n');
    await run(['push', '-m', 'seed'], env(ownerWc, ownerHome));

    for (const bad of ['nope', '', ' ', '\t']) {
      expect(
        await run(
          ['grant', mateDid, '--max-changes-per-hour', bad],
          env(ownerWc, ownerHome)
        )
      ).toBe(2);
      expect(
        await run(
          ['grant', mateDid, '--max-changes', bad],
          env(ownerWc, ownerHome)
        )
      ).toBe(2);
    }
    expect(
      await run(
        ['grant', mateDid, '--not-before', '2026-02-30T00:00:00Z'],
        env(ownerWc, ownerHome)
      )
    ).toBe(2);
    expect(
      await run(
        [
          'grant',
          mateDid,
          '--not-before',
          '2027-01-01T00:00:00Z',
          '--not-after',
          '2026-01-01T00:00:00Z',
        ],
        env(ownerWc, ownerHome)
      )
    ).toBe(2);

    expect(
      await run(
        [
          'grant',
          mateDid,
          '--paths',
          'src/**',
          '--max-changes-per-hour',
          '1',
          '--not-before',
          '2020-01-01T00:00:00Z',
          '--not-after',
          '2099-01-01T00:00:00Z',
        ],
        env(ownerWc, ownerHome)
      )
    ).toBe(0);
    const out: string[] = [];
    await run(['grants'], env(ownerWc, ownerHome, out));
    expect(out.join('\n')).toContain('1/h');
    expect(out.join('\n')).toContain('2099-01-01T00:00:00Z');

    const budgetOut: string[] = [];
    expect(
      await run(
        ['grants', mateDid, '--json'],
        env(ownerWc, ownerHome, budgetOut)
      )
    ).toBe(0);
    const budget = JSON.parse(budgetOut.join('')) as Record<string, unknown>;
    expect(budget).toMatchObject({
      agent: mateDid,
      eligible: true,
      limits: { spendUnit: 'land', maxChangesPerHour: 1 },
      expiry: { status: 'active' },
    });

    await run(['clone', 'http://t', 'proj2', mateWc], env(mateWc, mateHome));
    const ownerClient = new Client(
      'http://t',
      loadIdentity(ownerHome),
      fetchImpl
    );
    writeFileSync(join(mateWc, 'src', 'a.rs'), 'fn a() {}');
    expect(await run(['push', '-m', 'a'], env(mateWc, mateHome))).toBe(1);
    let mateLocal = await new Platform().openDurable(
      'proj2',
      new FileBackend(join(mateWc, '.thaddeus', 'store'))
    );
    expect(
      await ownerClient.land('proj2', mateLocal, mateLocal.log.heads('main'))
    ).toMatchObject({ landed: true });

    writeFileSync(join(mateWc, 'src', 'b.rs'), 'fn b() {}');
    expect(await run(['push', '-m', 'b'], env(mateWc, mateHome))).toBe(1);
    mateLocal = await new Platform().openDurable(
      'proj2',
      new FileBackend(join(mateWc, '.thaddeus', 'store'))
    );
    const rateDenied = await ownerClient.land(
      'proj2',
      mateLocal,
      mateLocal.log.heads('main')
    );
    expect(rateDenied).toMatchObject({ landed: false });
    expect(rateDenied.reason).toContain('hourly rate window');
  });
});

describe('policy and signed heads', () => {
  test('policy sets release creators, enforces --forbid-deletes, rejects globs, and clears cleanly', async () => {
    const { env, initHome } = serverFixture();
    const home = await initHome('pol');
    const wc = mkdtempSync(join(tmp, 'pol-wc-'));
    await run(['create', 'http://t', 'proj'], env(home, home));
    await run(['clone', 'http://t', 'proj', wc], env(wc, home));
    writeFileSync(join(wc, 'a.txt'), 'a\n');
    await run(['push', '-m', 'seed'], env(wc, home));

    const out: string[] = [];
    expect(await run(['policy'], env(wc, home, out))).toBe(0);
    expect(out.join('\n')).toContain('policy: default');

    out.length = 0;
    expect(
      await run(
        [
          'policy',
          'set',
          '--release-creators',
          'allowList',
          '--release-allow',
          'did:key:z1,did:key:z2',
          '--json',
        ],
        env(wc, home, out)
      )
    ).toBe(0);
    expect(JSON.parse(out.join('\n')).release).toEqual({
      creators: 'allowList',
      allow: ['did:key:z1', 'did:key:z2'],
    });

    expect(
      await run(['policy', 'set', '--forbid-deletes'], env(wc, home))
    ).toBe(0);
    rmSync(join(wc, 'a.txt'));
    out.length = 0;
    expect(await run(['push'], env(wc, home, out))).toBe(1);
    expect(out.join('\n')).toContain('forbid deletes');

    out.length = 0;
    expect(
      await run(
        ['policy', 'set', '--forbid-paths', '*.env'],
        env(wc, home, out)
      )
    ).toBe(1);
    expect(out.join('\n')).toContain('supports only exact paths');

    out.length = 0;
    expect(await run(['policy', 'clear'], env(wc, home, out))).toBe(0);
    expect(await run(['land'], env(wc, home))).toBe(0);
  });

  test('pull --bootstrap-head signs the saved base over a legacy server pointer once', async () => {
    const home = mkdtempSync(join(tmp, 'sh-home-'));
    const work = mkdtempSync(join(tmp, 'sh-work-'));
    await run(['identity', 'init'], { cwd: work, home, out: () => {} });
    const owner = loadIdentity(home);
    const op = signOp(
      {
        path: 'retired.txt',
        parents: [],
        lamport: 0,
        at: '2026-07-13T00:00:00.000Z',
        payload: null,
      },
      owner
    );
    const serverBackend = new MemoryBackend();
    await serverBackend.put(
      'repo/legacy/meta/repo',
      encodeRecord({ owner: owner.did })
    );
    await serverBackend.put(`repo/legacy/op/${op.id}`, encodeRecord(op));
    await serverBackend.put('repo/legacy/view/main', encodeRecord([]));
    const server = createServer({ backend: serverBackend });

    const sPath = join(work, '.thaddeus', 'store');
    const localBackend = new FileBackend(sPath);
    await localBackend.put(`repo/legacy/op/${op.id}`, encodeRecord(op));
    await localBackend.put('repo/legacy/view/main', encodeRecord([op.id]));
    saveConfig(work, {
      server: 'http://t',
      repo: 'legacy',
      view: 'main',
      base: [op.id],
    });
    const out: string[] = [];
    const env = {
      cwd: work,
      home,
      fetchImpl: server.fetch.bind(server),
      out: (l: string) => out.push(l),
    };

    expect(await run(['pull'], env)).toBe(1);
    expect(out.join('\n')).toContain('requires owner head bootstrap');
    out.length = 0;
    expect(await run(['pull', '--bootstrap-head'], env)).toBe(0);
    const view = (await (
      await server.fetch(new Request('http://t/repos/legacy/views/main'))
    ).json()) as { head: HeadRecordWire };
    expect(view.head.heads).toEqual([op.id]);
    const reopened = await new Platform().openDurable(
      'legacy',
      new FileBackend(sPath)
    );
    expect(reopened.headRecords.current('main')?.heads).toEqual([op.id]);
    out.length = 0;
    expect(await run(['pull', '--bootstrap-head'], env)).toBe(2);
    expect(out.join('\n')).toContain('signed head history already exists');
  });
});

describe('veto and outside reviewers', () => {
  test('owner veto blocks land, marks log, and reviewer grant/veto/withdraw/revoke persist offline', async () => {
    const { backend, env, initHome } = serverFixture();
    const owner = await initHome('v-owner');
    const reviewer = await initHome('v-rev');
    const wc = mkdtempSync(join(tmp, 'v-wc-'));
    await run(['create', 'http://t', 'rproj'], env(owner, owner));
    await run(['clone', 'http://t', 'rproj', wc], env(wc, owner));
    writeFileSync(join(wc, 'auth.rs'), 'fn refresh() {}');
    expect(await run(['push', '--no-land'], env(wc, owner))).toBe(0);

    const out: string[] = [];
    await run(['log', '--json'], env(wc, owner, out));
    const op = JSON.parse(out[0])[0].id as string;

    // Unauthorized reviewer and bad reviewer grant flags fail cleanly.
    expect(await run(['veto', op], env(wc, reviewer))).toBe(1);
    for (const opts of [
      [],
      ['--paths', 'a/../b'],
      ['--paths', '**', '--max-active-vetoes', '0'],
    ]) {
      expect(
        await run(
          ['reviewer', 'grant', loadIdentity(reviewer).did, ...opts],
          env(wc, owner)
        )
      ).toBe(2);
    }

    expect(
      await run(
        [
          'reviewer',
          'grant',
          loadIdentity(reviewer).did,
          '--paths',
          'auth.rs',
          '--max-active-vetoes',
          '2',
        ],
        env(wc, owner)
      )
    ).toBe(0);
    out.length = 0;
    await run(['reviewer', 'list', '--json'], env(wc, owner, out));
    const grant = JSON.parse(out[0])[0].id as string;

    expect(await run(['veto', op, '--grant', 'wrong'], env(wc, reviewer))).toBe(
      1
    );
    expect(
      await run(
        ['veto', op, '--grant', grant, '-m', 'review required'],
        env(wc, reviewer)
      )
    ).toBe(0);
    out.length = 0;
    await run(['log'], env(wc, owner, out));
    expect(out.join('\n')).toContain('⛔');
    expect(await run(['land'], env(wc, owner))).toBe(1);

    out.length = 0;
    await run(['vetoes', op, '--json'], env(wc, reviewer, out));
    const vetoId = JSON.parse(out[0]).vetoes[0].id as string;
    expect(await run(['veto', 'withdraw', vetoId], env(wc, reviewer))).toBe(0);

    const offline = {
      ...env(wc, reviewer, out),
      fetchImpl: () => Promise.reject(new Error('offline')),
    };
    out.length = 0;
    expect(await run(['vetoes', op, '--json'], offline)).toBe(0);
    expect(JSON.parse(out[0]).vetoes[0].lifecycle).toBe('withdrawn');

    // Legacy outsider veto does not block.
    const cfg = loadConfig(wc);
    const legacy = new VetoLog(
      scoped(new FileBackend(storePath(wc, cfg)), `repo/${cfg.repo}/`)
    );
    await legacy.ingest(
      signVeto(
        { op, reason: 'legacy', at: new Date().toISOString() },
        loadIdentity(reviewer)
      )
    );
    out.length = 0;
    await run(['log', '--json'], offline);
    expect(JSON.parse(out[0])[0].vetoed).toBe(false);

    expect(await run(['reviewer', 'revoke', grant], env(wc, owner))).toBe(0);
    expect(await run(['veto', op, '--grant', grant], env(wc, reviewer))).toBe(
      1
    );
    const serverReviews = await ReviewLog.load(
      scoped(backend, 'repo/rproj/'),
      'rproj',
      loadIdentity(owner).did
    );
    expect(serverReviews.grants()).toHaveLength(0);
  });

  test('successful grant, veto, withdraw, and revoke retain local records if history refresh fails', async () => {
    for (const action of ['grant', 'veto', 'withdraw', 'revoke'] as const) {
      const backend = new MemoryBackend();
      const srv = createServer({ backend });
      const ownerHome = mkdtempSync(join(tmp, `s-o-${action}-`));
      const revHome = mkdtempSync(join(tmp, `s-r-${action}-`));
      const wc = mkdtempSync(join(tmp, `s-wc-${action}-`));
      const rwc = mkdtempSync(join(tmp, `s-rwc-${action}-`));
      const out: string[] = [];
      let failHistory = false;
      const e = (rev = false) => ({
        cwd: rev ? rwc : wc,
        home: rev ? revHome : ownerHome,
        out: (l: string) => out.push(l),
        fetchImpl: (req: Request) =>
          failHistory &&
          req.method === 'GET' &&
          new URL(req.url).pathname.endsWith('/vetoes')
            ? Promise.reject(new Error('lost'))
            : srv.fetch(req),
      });
      await run(['identity', 'init'], e(false));
      await run(['identity', 'init'], e(true));
      await run(['create', 'http://t', 'sync'], e(false));
      await run(['clone', 'http://t', 'sync', wc], e(false));
      writeFileSync(join(wc, 'auth.rs'), 'fn f() {}');
      await run(['push'], e(false));
      await run(['clone', 'http://t', 'sync', rwc], e(true));
      out.length = 0;
      await run(['log', '--json'], e(false));
      const op = JSON.parse(out[0])[0].id as string;
      const grantArgs = [
        'reviewer',
        'grant',
        loadIdentity(revHome).did,
        '--paths',
        'auth.rs',
      ];
      let grant = '';
      let veto = '';
      if (action !== 'grant') {
        await run(grantArgs, e(false));
        out.length = 0;
        await run(['reviewer', 'list', '--json'], e(false));
        grant = JSON.parse(out[0])[0].id;
      }
      if (action === 'withdraw') {
        await run(['veto', op], e(true));
        out.length = 0;
        await run(['vetoes', op, '--json'], e(true));
        veto = JSON.parse(out[0]).vetoes[0].id;
      }
      const args =
        action === 'grant'
          ? grantArgs
          : action === 'veto'
            ? ['veto', op]
            : action === 'withdraw'
              ? ['veto', 'withdraw', veto]
              : ['reviewer', 'revoke', grant];
      failHistory = true;
      out.length = 0;
      const isRev = action === 'veto' || action === 'withdraw';
      expect(await run(args, e(isRev))).toBe(0);
      expect(out.join('\n')).toContain('warning:');
      const root = isRev ? rwc : wc;
      const cfg = loadConfig(root);
      const local = await ReviewLog.load(
        scoped(new FileBackend(storePath(root, cfg)), 'repo/sync/'),
        'sync',
        loadIdentity(ownerHome).did
      );
      if (action === 'grant') expect(local.grants()).toHaveLength(1);
      if (action === 'revoke') expect(local.grants()).toHaveLength(0);
      if (isRev) {
        out.length = 0;
        expect(await run(['vetoes', op, '--json'], e(true))).toBe(0);
        expect(JSON.parse(out[0]).vetoes[0].lifecycle).toBe(
          action === 'withdraw' ? 'withdrawn' : 'active'
        );
      }
    }
  });
});
