// A stand-in for a trusted-service process that lands, for the process death
// and racing-process tests. Every mode opens the same FileBackend directory,
// as a restarted or second process would.
//
//   setup <dir>                     a tenant whose `main` needs one approval
//                                   and a passing `test` check, and that
//                                   evidence for the first candidate
//   land <dir> <attempt> [<kill>]   lands the first candidate; with `kill`,
//                                   dies by SIGKILL after `reserve` (the
//                                   attempt's version is reserved) or after
//                                   `record` (the head record is written)
//   inspect <dir>                   prints the head chain and the audit
//
// With READY_FILE and GO_FILE set, `land` authorizes, creates READY_FILE,
// and lands only once GO_FILE exists, so racing processes land together.

import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Authority, AuthorityError, proveAction, proveIssue } from '../../src';

await ready();

const [mode, dir = '', attempt = '', kill] = process.argv.slice(2);
const secret = (name: string): Uint8Array => {
  const file = join(dir, `${name}.key`);
  try {
    return new Uint8Array(readFileSync(file));
  } catch {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    writeFileSync(file, fresh);
    return fresh;
  }
};
const service = Identity.fromSeed(secret('service'));
const admin = Identity.fromSeed(secret('admin'));
const integrator = Identity.fromSeed(secret('integrator'));
const reviewer = Identity.fromSeed(secret('reviewer'));
const runner = Identity.fromSeed(secret('runner'));
const TENANT = 'acme';

// Dies the moment the chosen write has happened, before anything else runs.
function dying(backend: FileBackend, point: string | undefined): FileBackend {
  if (point === undefined) return backend;
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (point === 'reserve' && prop === 'putIf') {
        return async (...args: unknown[]) => {
          const result = await call(...args);
          if (String(args[0]).startsWith('authority/attempt/')) {
            process.kill(process.pid, 'SIGKILL');
          }
          return result;
        };
      }
      if (point === 'record' && prop === 'putIfAbsent') {
        return async (...args: unknown[]) => {
          const result = await call(...args);
          if (
            result === true &&
            String(args[0]).startsWith('authority/head/')
          ) {
            process.kill(process.pid, 'SIGKILL');
          }
          return result;
        };
      }
      return call;
    },
  });
}

const backend = dying(new FileBackend(join(dir, 'state')), kill);
const authority = await Authority.open({ backend, signer: service });

async function use(
  who: Identity,
  kind: 'human' | 'worker',
  scope: 'integrate' | 'review' | 'execute'
) {
  const grants = [{ repo: 'app', scopes: [scope], paths: ['**'] }];
  const request = {
    service: authority.did,
    tenant: TENANT,
    principal: who.did,
    subject: who.did,
    kind,
    grants,
  };
  const { token } = await authority.issue(request, proveIssue(who, request));
  const action = { scope, tenant: TENANT, repo: 'app', paths: ['**'] };
  return authority.authorize(token, action, proveAction(who, token, action));
}

const first = {
  view: 'main',
  base: null,
  revision: 'rev-1',
  paths: ['src/a.ts'],
};

if (mode === 'setup') {
  const grant = (scope: string) => [
    { repo: 'app', scopes: [scope as never], paths: ['**'] },
  ];
  await authority.createTenant(TENANT, {
    admins: [admin.did],
    members: [
      { subject: integrator.did, kind: 'worker', grants: grant('integrate') },
      { subject: reviewer.did, kind: 'human', grants: grant('review') },
      { subject: runner.did, kind: 'worker', grants: grant('execute') },
    ],
    landing: [{ repo: 'app', view: 'main', approvals: 1, checks: ['test'] }],
  });
  const approval = await authority.approve(
    await use(reviewer, 'human', 'review'),
    first
  );
  const check = await authority.recordCheck(
    await use(runner, 'worker', 'execute'),
    first,
    { name: 'test', outcome: 'pass' }
  );
  writeFileSync(
    join(dir, 'evidence.json'),
    JSON.stringify([approval.id, check.id])
  );
}

if (mode === 'land') {
  const evidence = JSON.parse(
    readFileSync(join(dir, 'evidence.json'), 'utf8')
  ) as string[];
  const authorization = await use(integrator, 'worker', 'integrate');
  // Tells a racing test this process is done with replay nonces.
  const { READY_FILE, GO_FILE } = process.env;
  if (READY_FILE !== undefined) writeFileSync(READY_FILE, '');
  if (GO_FILE !== undefined) {
    for (let i = 0; !existsSync(GO_FILE); i++) {
      if (i > 6000) throw new Error('no go signal within 60 s');
      await Bun.sleep(5);
    }
  }
  let out: unknown;
  try {
    const record = await authority.land(authorization, {
      view: first.view,
      attempt,
      base: first.base,
      revision: first.revision,
      changedPaths: first.paths,
      evidence,
    });
    out = { landed: record.id, version: record.version };
  } catch (error) {
    if (!(error instanceof AuthorityError)) throw error;
    out = { refused: error.code, message: error.message };
  }
  process.stdout.write(JSON.stringify(out));
}

if (mode === 'inspect') {
  const chain = [];
  for (let version = 0; ; version++) {
    const record = await authority.headAt(TENANT, 'app', 'main', version);
    if (record === null) break;
    chain.push({
      version: record.version,
      id: record.id,
      attempt: record.v === 2 ? record.attempt : null,
    });
  }
  const audit = (await authority.audit(TENANT))
    .filter((r) => r.event === 'history.land')
    .map((r) => `${r.outcome}${r.code === undefined ? '' : `:${r.code}`}`);
  process.stdout.write(JSON.stringify({ chain, audit }));
}
