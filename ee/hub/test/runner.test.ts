import { Identity } from '@thaddeus.run/identity';
import {
  CALL_FILES,
  openSession,
  WorkspaceClient,
} from '@thaddeus.run/workspace';
import { expect, test } from 'bun:test';

import { createWorkspaceHandler } from '../../../packages/workspace/src';
import {
  editor,
  migrated,
  service,
} from '../../../packages/workspace/test/helpers';
import { type Execution, startWorker } from '../runner/start';
import { WorkerEnvironment } from '../runner/workload';

// Stop even an unexpected launch so a failed assertion leaves no dev worker.
async function refusal(launch: Promise<{ stop(): Promise<void> }>) {
  return launch.then(
    async (worker) => {
      await worker.stop();
      throw new Error('Expected the runner to refuse the request');
    },
    (error: unknown) => error
  );
}

test('THA-136 and THA-140: worker source, inputs and credentials stay with one run', async () => {
  const hub = await service();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: createWorkspaceHandler({
      authority: hub.authority,
      workspaces: hub.workspaces,
      now: hub.clock.now,
    }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const control = base + '/first/issue';
  const dev = `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    writeFileSync('/tmp/cache/entry', 'private');
    writeFileSync('dev-only', 'private');
    Bun.spawn(['/bin/bun', '-e', 'setInterval(() => {}, 1000)'], { stdout: 'inherit' });
    const status = await fetch('${control}').then(r => r.status, () => 'offline');
    const local = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('dev') });
    console.log(JSON.stringify({
      loopback: await (await fetch(local.url)).text(),
      source: readFileSync('src/main.rs', 'utf8'),
      outside: existsSync(${JSON.stringify(import.meta.path)}),
      host: existsSync('/proc/${process.pid}'),
      control: status,
      input: process.env.THAD_INPUT_FIXTURE,
      ambient: process.env.THA_136_SENTINEL ?? null,
      id: process.env.THAD_EXECUTION_ID,
    }));
    setInterval(() => {}, 1000);
  `;

  const extra = Array.from({ length: CALL_FILES }, (_, i) => 'src/file-' + i);
  async function tenant(name: string) {
    const member = Identity.create();
    await migrated(
      hub,
      [{ who: member, kind: 'human', grants: editor() }],
      [
        {
          'src/main.rs': name + ' tenant',
          'src/dev.ts': dev,
          'README.md': 'private',
        },
      ],
      undefined,
      name
    );
    const url = base + '/' + name;
    async function agent(scopes: ('read' | 'edit')[]) {
      const key = Identity.create();
      const session = await openSession({
        url,
        tenant: name,
        service: hub.authority.did,
        principal: member,
        subject: key.did,
        grants: [{ repo: 'web', scopes, paths: ['**'] }],
      });
      const client = new WorkspaceClient({
        url,
        tenant: name,
        repo: 'web',
        key,
        token: session.token,
      });
      return { key, client };
    }
    const owner = await agent(['read', 'edit']);
    const ws = await owner.client.create({ name });
    if (name === 'second') {
      await owner.client.write(
        ws.id,
        extra.map((path) => ({
          kind: 'write',
          path,
          bytes: new TextEncoder().encode(path),
        }))
      );
    }
    const reader = await agent(['read']);
    await owner.client.share(
      ws.id,
      [{ did: reader.key.did, scopes: ['read'], paths: ['src/**'] }],
      0
    );
    return { id: ws.id, client: reader.client };
  }

  try {
    const first = await tenant('first');
    const reader = first.client;
    const request = {
      workspace: first.id,
      seq: 0,
      paths: ['src/main.rs', 'src/dev.ts'],
      kind: 'development' as const,
      args: ['src/dev.ts'],
    };
    if (
      process.platform !== 'linux' ||
      process.arch !== 'x64' ||
      process.getuid?.() === 0
    ) {
      expect(await refusal(startWorker(reader, request))).toMatchObject({
        message: expect.stringContaining('unprivileged Linux x64'),
      });
      return;
    }
    expect((await fetch(control)).status).toBe(405);
    expect(
      await refusal(startWorker(reader, { ...request, paths: ['README.md'] }))
    ).toMatchObject({ code: 'scope_denied' });
    const second = await tenant('second');
    const other = second.client;
    expect(await refusal(startWorker(other, request))).toMatchObject({
      code: 'not_found',
    });
    expect(
      await refusal(startWorker(reader, { ...request, seq: 1 }))
    ).toMatchObject({
      message: expect.stringContaining('Workspace changed'),
    });
    await checkWorkloads(reader, other, request);
    const previous = process.env.THA_136_SENTINEL;
    process.env.THA_136_SENTINEL = 'host';
    try {
      const worker = await startWorker(reader, request, {
        FIXTURE: 'explicit',
      });
      const stream = worker.stdout.getReader();
      try {
        const { value } = await stream.read();
        expect(JSON.parse(new TextDecoder().decode(value))).toEqual({
          source: 'first tenant',
          loopback: 'dev',
          outside: false,
          host: false,
          control: 'offline',
          input: 'explicit',
          ambient: null,
          id: worker.identity.id,
        });
        const build = await startWorker(other, {
          ...request,
          workspace: second.id,
          seq: 1,
          paths: ['src/main.rs', ...extra],
          kind: 'build',
          args: [
            '-e',
            `
            import { existsSync, readFileSync } from 'node:fs';
            console.log(readFileSync('src/main.rs', 'utf8'), readFileSync('${extra.at(-1)}', 'utf8'), existsSync('dev-only'),
              existsSync('/tmp/cache/entry'), process.env.THAD_INPUT_FIXTURE);
            process.exit(17);
          `,
          ],
        });
        expect(build.identity.tenant).not.toBe(worker.identity.tenant);
        expect(await new Response(build.stdout).text()).toBe(
          `second tenant ${extra.at(-1)} false false undefined\n`
        );
        expect(await build.exited).toBe(17);
      } finally {
        await worker.stop();
      }
      expect((await stream.read()).done).toBe(true);
      const retry = await startWorker(reader, {
        ...request,
        kind: 'test',
        args: [
          '-e',
          `import { existsSync } from 'node:fs';
          process.exit(Number(existsSync('dev-only') || existsSync('/tmp/cache/entry')));`,
        ],
      });
      expect(retry.identity.id).not.toBe(worker.identity.id);
      expect(await retry.exited).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.THA_136_SENTINEL;
      else process.env.THA_136_SENTINEL = previous;
    }
  } finally {
    await server.stop(true);
  }
}, 30_000);

// Exercise the grant against the same live workspace and two tenant readers.
async function checkWorkloads(
  reader: WorkspaceClient,
  other: WorkspaceClient,
  request: Execution
) {
  const secret = crypto.randomUUID();
  const digest = new Bun.CryptoHasher('sha256').update(secret).digest('hex');
  const leases: AbortSignal[] = [];
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<string>();
  const settings = {
    tenant: 'first',
    repo: 'web',
    name: 'production',
    approval: 'required' as const,
    secrets: new Map([
      [
        'TOKEN',
        ({ id }: { id: string }, signal: AbortSignal) => {
          leases.push(signal);
          return Promise.resolve(id + ':' + secret);
        },
      ],
      ['OTHER', () => Promise.resolve('other')],
      ['BROKEN', () => Promise.reject(new Error(secret))],
      [
        'SLOW',
        () => {
          started.resolve();
          return delayed.promise;
        },
      ],
    ]),
  };
  const production = new WorkerEnvironment(settings);
  const staging = new WorkerEnvironment({
    ...settings,
    name: 'staging',
    approval: 'automatic',
  });
  const check = `
    const token = process.env.THAD_SECRET_TOKEN;
    console.log(token);
    console.error(token);
    const [id, value] = token.split(':');
    if (id === process.env.THAD_EXECUTION_ID &&
        new Bun.CryptoHasher('sha256').update(value).digest('hex') === '${digest}' &&
        !process.env.THAD_SECRET_OTHER && process.env.THAD_INPUT_MODE === 'safe' &&
        (await Bun.file('src/main.rs').text()) === 'first tenant') process.exit(0);
    process.exit(1);
  `;
  const job = {
    ...request,
    kind: 'test' as const,
    args: ['-e', check],
    inputs: { MODE: 'safe' },
    secrets: ['TOKEN'],
    expiresAt: Date.now() + 30_000,
  };
  const queued = production.grant(job);
  const denied = { message: 'Worker credentials unavailable' };
  expect(() => staging.approve(queued)).toThrow();
  expect(() => staging.grant({ ...job, secrets: ['UNKNOWN'] })).toThrow();
  expect(await refusal(production.start(reader, queued))).toMatchObject(denied);
  production.approve(queued);
  expect(await refusal(production.start(other, queued))).toMatchObject(denied);
  const revoked = staging.grant(job);
  staging.revoke(revoked);
  const expired = staging.grant({ ...job, expiresAt: Date.now() + 20 });
  await Bun.sleep(25);
  for (const grant of [
    revoked,
    expired,
    structuredClone(staging.grant(job)),
    staging.grant({ ...job, seq: 1 }),
    staging.grant({ ...job, secrets: ['BROKEN'] }),
  ]) {
    expect(await refusal(staging.start(reader, grant))).toMatchObject(denied);
  }
  expect(leases).toHaveLength(0);

  const pending = staging.grant({ ...job, secrets: ['SLOW', 'TOKEN'] });
  const launch = refusal(staging.start(reader, pending));
  expect(await Promise.race([started.promise, launch])).toBeUndefined();
  staging.revoke(pending);
  delayed.resolve(secret);
  expect(await launch).toMatchObject(denied);
  expect(leases).toHaveLength(0);

  // Editing the original request cannot change what was approved.
  job.args[1] = 'process.exit(2)';
  job.inputs.MODE = 'changed';
  job.secrets.push('OTHER');
  const run = await production.start(reader, queued);
  expect(await new Response(run.stdout).text()).toBe('');
  expect(await run.exited).toBeUndefined();
  expect(production.passed(queued)).toBe(true);
  expect(leases[0].aborted).toBe(true);
  expect(run.identity).toEqual({
    id: queued.identity.id,
    tenant: 'first',
    repo: 'web',
    environment: 'production',
    workspace: request.workspace,
    seq: 0,
    kind: 'test',
    expiresAt: job.expiresAt,
  });
  expect(JSON.stringify({ queued, run })).not.toContain(secret);
  expect(await refusal(production.start(reader, queued))).toMatchObject(denied);

  const live = staging.grant({
    ...job,
    args: ['-e', 'setInterval(() => {}, 1000)'],
  });
  const devWorker = await staging.start(reader, live);
  staging.revoke(live);
  expect(await devWorker.exited).toBeUndefined();
  expect(staging.passed(live)).toBe(false);
  const restart = await startWorker(reader, {
    ...request,
    args: ['-e', 'console.log(process.env.THAD_SECRET_TOKEN)'],
  });
  expect(await new Response(restart.stdout).text()).toBe('undefined\n');
  expect(await restart.exited).toBe(0);
}
