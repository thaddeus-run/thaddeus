// Child OS process stand-in over a shared FileBackend for SIGKILL crash
// recovery, warm-process coordination, and multi-process landing races.
import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  Authority,
  AuthorityError,
  KeyCustody,
  LocalRootKey,
  type PrincipalKind,
  proveAction,
  proveIssue,
  proveRevoke,
  type Scope,
} from '../../src';

await ready();

const [mode, dir = '', arg3 = '', arg4] = process.argv.slice(2);
const TENANT = 'acme';
const seed = (n: number) => new Uint8Array(32).fill(n);
const [service, admin, integrator, alice, bob, agent, runner] = [
  1, 2, 3, 4, 5, 6, 8,
].map((n) => Identity.fromSeed(seed(n))) as [
  Identity,
  Identity,
  Identity,
  Identity,
  Identity,
  Identity,
  Identity,
];
const root = LocalRootKey.fromBytes(seed(7));
const g = (scopes: Scope[]) => [{ repo: 'app', scopes, paths: ['**'] }];

function dying(backend: FileBackend, killAt?: string): FileBackend {
  const spec =
    killAt === 'revoke'
      ? { prop: 'putIfAbsent', prefix: 'authority/revocation/', ok: false }
      : killAt === 'reserve'
        ? { prop: 'putIf', prefix: 'authority/attempt/', ok: false }
        : killAt === 'record'
          ? { prop: 'putIfAbsent', prefix: 'authority/head/', ok: true }
          : undefined;
  if (spec === undefined) return backend;
  return new Proxy(backend, {
    get(target, prop) {
      const fn = Reflect.get(target, prop, target) as unknown;
      if (typeof fn !== 'function') return fn;
      const call = (...a: unknown[]) =>
        (fn as (...x: unknown[]) => unknown).apply(target, a);
      if (prop !== spec.prop) return call;
      return async (...a: unknown[]) => {
        const res = await call(...a);
        if (
          (!spec.ok || res === true) &&
          String(a[0]).startsWith(spec.prefix)
        ) {
          process.kill(process.pid, 'SIGKILL');
        }
        return res;
      };
    },
  });
}

const killAt =
  mode === 'coord-revoke' && arg3 === 'kill'
    ? 'revoke'
    : mode === 'land'
      ? arg4
      : undefined;
const backend = dying(new FileBackend(join(dir, 'state')), killAt);
const authority = await Authority.open({ backend, signer: service });

const issueTok = async (
  who: Identity,
  kind: PrincipalKind,
  scopes: Scope[]
) => {
  const req = {
    service: authority.did,
    tenant: TENANT,
    principal: who.did,
    subject: who.did,
    kind,
    grants: g(scopes),
  };
  return (await authority.issue(req, proveIssue(who, req))).token;
};

const auth = async (who: Identity, kind: PrincipalKind, scope: Scope) => {
  const tok = await issueTok(who, kind, [scope]);
  const action = { scope, tenant: TENANT, repo: 'app', paths: ['**'] };
  return authority.authorize(tok, action, proveAction(who, tok, action));
};

const sync = async (readyFile?: string, goFile?: string) => {
  if (readyFile !== undefined) writeFileSync(readyFile, '');
  if (goFile !== undefined) {
    for (let i = 0; !existsSync(goFile); i++) {
      if (i > 6000) throw new Error('no go signal');
      await Bun.sleep(5);
    }
  }
};

const out = (v: unknown) => process.stdout.write(JSON.stringify(v));

if (mode === 'coord-setup') {
  await authority.createTenant(TENANT, {
    admins: [admin.did],
    members: [
      { subject: integrator.did, kind: 'worker', grants: g(['integrate']) },
      { subject: alice.did, kind: 'human', grants: g(['review']) },
    ],
    landing: [],
  });
}

if (mode === 'coord-warm') {
  const a = await auth(integrator, 'worker', 'integrate');
  const first = await authority.land(a, {
    view: 'main',
    attempt: 'warm',
    base: null,
    revision: 'rev-1',
    changedPaths: ['src/a.ts'],
  });
  const tryLand = async (attempt: string) => {
    try {
      const next = await authority.land(a, {
        view: 'main',
        attempt,
        base: first.id,
        revision: 'rev-2',
        changedPaths: ['src/a.ts'],
      });
      return { landed: next.id, version: next.version };
    } catch (e) {
      if (!(e instanceof AuthorityError)) throw e;
      return { refused: e.code };
    }
  };
  await sync(process.env.READY_FILE, process.env.GO_FILE);
  const o1 = await tryLand('after-1');
  if (process.env.READY_FILE_2 !== undefined) {
    await sync(process.env.READY_FILE_2, process.env.GO_FILE_2);
    out([o1, await tryLand('after-2')]);
  } else out(o1);
}

if (mode === 'coord-veto') {
  const veto = await authority.veto(await auth(alice, 'human', 'review'), {
    view: 'main',
    reason: 'hold',
  });
  out({ id: veto.id });
}

if (mode === 'coord-withdraw') {
  await authority.withdrawVeto(await auth(alice, 'human', 'review'), {
    view: 'main',
    veto: arg3,
  });
}

if (mode === 'coord-revoke') {
  const req = {
    service: authority.did,
    tenant: TENANT,
    actor: admin.did,
    target: { did: integrator.did },
  };
  await authority.revoke(req, proveRevoke(admin, req));
}

if (mode === 'coord-inspect') {
  out({
    revocations: await backend.list('authority/revocation/'),
    audit: (await authority.audit(TENANT)).map(
      (r) => `${r.event} ${r.outcome}`
    ),
  });
}

if (mode === 'land-setup') {
  await authority.createTenant(TENANT, {
    admins: [admin.did],
    members: [
      { subject: integrator.did, kind: 'worker', grants: g(['integrate']) },
      { subject: alice.did, kind: 'human', grants: g(['review']) },
      { subject: bob.did, kind: 'human', grants: g(['review']) },
      { subject: runner.did, kind: 'worker', grants: g(['execute']) },
    ],
    landing: [{ repo: 'app', view: 'main', approvals: 2, checks: ['test'] }],
  });
  const candidate = {
    view: 'main',
    base: null,
    revision: 'rev-1',
    paths: ['src/a.ts'],
  };
  const a1 = await authority.approve(
    await auth(alice, 'human', 'review'),
    candidate
  );
  const a2 = await authority.approve(
    await auth(bob, 'human', 'review'),
    candidate
  );
  const c1 = await authority.recordCheck(
    await auth(runner, 'worker', 'execute'),
    candidate,
    { name: 'test', outcome: 'pass' }
  );
  writeFileSync(
    join(dir, 'evidence.json'),
    JSON.stringify([a1.id, a2.id, c1.id])
  );
}

if (mode === 'land') {
  const evidence = JSON.parse(
    readFileSync(join(dir, 'evidence.json'), 'utf8')
  ) as string[];
  const a = await auth(integrator, 'worker', 'integrate');
  await sync(process.env.READY_FILE, process.env.GO_FILE);
  try {
    const rec = await authority.land(a, {
      view: 'main',
      attempt: arg3,
      base: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
      evidence,
    });
    out({ landed: rec.id, version: rec.version });
  } catch (e) {
    if (!(e instanceof AuthorityError)) throw e;
    out({ refused: e.code });
  }
}

if (mode === 'land-inspect') {
  const chain = [];
  for (let version = 0; ; version++) {
    const r = await authority.headAt(TENANT, 'app', 'main', version);
    if (r === null) break;
    chain.push({
      version: r.version,
      id: r.id,
      attempt: r.v === 2 ? r.attempt : null,
    });
  }
  const audit = (await authority.audit(TENANT))
    .filter((r) => r.event === 'history.land')
    .map((r) => `${r.outcome}${r.code === undefined ? '' : `:${r.code}`}`);
  out({ chain, audit });
}

if (mode === 'crash') {
  const custody = new KeyCustody({ authority, backend, root });
  const READ = {
    scope: 'read' as const,
    tenant: TENANT,
    repo: 'app',
    paths: ['src/a.ts'],
  };
  await authority.createTenant(TENANT, {
    admins: [admin.did],
    members: [
      { subject: agent.did, kind: 'agent', grants: g(['read', 'edit']) },
      {
        subject: integrator.did,
        kind: 'worker',
        grants: g(['integrate', 'execute']),
      },
    ],
  });
  const kept = await issueTok(agent, 'agent', ['read', 'edit']);
  const revoked = await issueTok(agent, 'agent', ['read']);
  const workerTok = await issueTok(integrator, 'worker', [
    'integrate',
    'execute',
  ]);
  const edit = { ...READ, scope: 'edit' as const };
  const sealed = await custody.seal(
    await authority.authorize(kept, edit, proveAction(agent, kept, edit)),
    'src/a.ts',
    new TextEncoder().encode('survives a crash')
  );
  const intAct = { ...READ, scope: 'integrate' as const };
  const head = await authority.advance(
    await authority.authorize(
      workerTok,
      intAct,
      proveAction(integrator, workerTok, intAct)
    ),
    {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
    }
  );
  const execAct = { ...READ, scope: 'execute' as const, paths: ['**'] };
  const ticket = await authority.queue(
    await authority.authorize(
      workerTok,
      execAct,
      proveAction(integrator, workerTok, execAct)
    )
  );
  const usedProof = proveAction(agent, kept, READ);
  await authority.authorize(kept, READ, usedProof);
  const revReq = {
    service: authority.did,
    tenant: TENANT,
    actor: admin.did,
    target: { credential: revoked },
  };
  await authority.revoke(revReq, proveRevoke(admin, revReq));
  writeFileSync(
    join(dir, 'crash.json'),
    JSON.stringify({
      kept,
      revoked,
      ticket,
      usedProof,
      headId: head.id,
      sealed: {
        v: sealed.v,
        keyVersion: sealed.keyVersion,
        nonce: Buffer.from(sealed.nonce).toString('base64'),
        ciphertext: Buffer.from(sealed.ciphertext).toString('base64'),
      },
    })
  );
  process.kill(process.pid, 'SIGKILL');
}

if (mode === 'recover') {
  const custody = new KeyCustody({ authority, backend, root });
  const READ = {
    scope: 'read' as const,
    tenant: TENANT,
    repo: 'app',
    paths: ['src/a.ts'],
  };
  const saved = JSON.parse(readFileSync(join(dir, 'crash.json'), 'utf8')) as {
    kept: string;
    revoked: string;
    ticket: string;
    usedProof: { timestamp: number; nonce: string; signature: string };
    headId: string;
    sealed: { v: 1; keyVersion: number; nonce: string; ciphertext: string };
  };
  const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
    try {
      await fn();
      return 'ok';
    } catch (e) {
      if (e instanceof AuthorityError) return e.code;
      throw e;
    }
  };
  const readAuth = await authority.authorize(
    saved.kept,
    READ,
    proveAction(agent, saved.kept, READ)
  );
  const plaintext = new TextDecoder().decode(
    await custody.open(readAuth, 'src/a.ts', {
      v: saved.sealed.v,
      keyVersion: saved.sealed.keyVersion,
      nonce: new Uint8Array(Buffer.from(saved.sealed.nonce, 'base64')),
      ciphertext: new Uint8Array(
        Buffer.from(saved.sealed.ciphertext, 'base64')
      ),
    })
  );
  const head = await authority.head(TENANT, 'app', 'main');
  const revokedCode = await codeOf(() =>
    authority.authorize(
      saved.revoked,
      READ,
      proveAction(agent, saved.revoked, READ)
    )
  );
  const replayedCode = await codeOf(() =>
    authority.authorize(saved.kept, READ, saved.usedProof)
  );
  const redeem = await codeOf(() => authority.redeem(saved.ticket));
  const redeemAgain = await codeOf(() => authority.redeem(saved.ticket));
  const audit = (await authority.audit(TENANT)).map(
    (r) => `${r.event}:${r.outcome}`
  );
  out({
    read: 'ok',
    plaintext,
    revoked: revokedCode,
    replayed: replayedCode,
    headVersion: head?.version,
    headSame: head?.id === saved.headId,
    redeem,
    redeemAgain,
    audit,
  });
}
