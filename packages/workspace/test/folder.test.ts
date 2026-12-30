import { Identity } from '@thaddeus.run/identity';
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createWorkspaceHandler,
  virtualStore,
  WorkspaceClient,
  type WorkspaceClientOptions,
} from '../src';
import {
  createFolderAdapter,
  UNSUPPORTED_FILESYSTEM_BEHAVIOR,
} from '../src/folder';
import { migrated, refused, service, session, tempDir, text } from './helpers';

const TREE = {
  'src/api.ts': 'export function run() { return 1 }\n',
  'src/app.ts': "import { run } from './api';\nexport const out = run();\n",
  'src/empty.ts': '',
  'docs/secret.md': 'restricted\n',
};

async function setupSnapshot() {
  const s = await service();
  const owner = Identity.create();
  const worker = Identity.create();
  await migrated(
    s,
    [
      {
        who: owner,
        grants: [{ repo: 'web', scopes: ['read', 'edit'], paths: ['**'] }],
      },
      {
        who: worker,
        grants: [
          {
            repo: 'web',
            scopes: ['read', 'execute'],
            paths: ['src/**'],
          },
        ],
      },
    ],
    [TREE]
  );
  const handler = createWorkspaceHandler(s);
  const connect = async (
    who: Identity,
    grants: Parameters<typeof session>[2]['grants'],
    covered?: WorkspaceClientOptions['covered']
  ): Promise<WorkspaceClientOptions> => ({
    url: 'http://localhost/acme',
    tenant: 'acme',
    repo: 'web',
    key: who,
    token: await session(s, who, { grants }),
    ...(covered === undefined ? {} : { covered }),
    fetch: (request) => handler(request),
  });
  const ownerOpts = await connect(owner, [
    { repo: 'web', scopes: ['read', 'edit'], paths: ['**'] },
  ]);
  const ownerClient = new WorkspaceClient(ownerOpts);
  const ownerRepo = await virtualStore(ownerOpts).open('acme/web');
  const wc = await ownerRepo.checkout(
    { view: 'main' },
    { copyOnWrite: true, retry: 'folder-open' }
  );
  await wc.patch(
    [
      {
        path: 'src/api.ts',
        edits: [{ find: 'return 1', replace: 'return 2' }],
      },
    ],
    { retry: 'folder-edit', expect: wc.at }
  );
  const at1 = await ownerRepo.workcopy(wc.workspace);
  const { snapshot: ownerSnap } = await at1.snapshot('ready', {
    retry: 'folder-cp',
    expect: at1.at,
  });
  await ownerClient.share(
    wc.workspace,
    [{ did: worker.did, scopes: ['read'], paths: ['src/**'] }],
    0
  );
  const workerOpts = await connect(
    worker,
    [{ repo: 'web', scopes: ['read', 'execute'], paths: ['src/**'] }],
    { paths: ['src/**'] }
  );
  const workerClient = new WorkspaceClient(workerOpts);
  const workerRepo = await virtualStore(workerOpts).open('acme/web');
  const workerSnap = await workerRepo.snapshot(wc.workspace, 'ready');
  return { ownerSnap, workerSnap, workerClient, workerOpts };
}

test('THA-114: concurrent tool runs materialize isolated verified directories and clean up', async () => {
  const { ownerSnap, workerSnap, workerClient } = await setupSnapshot();
  const base = tempDir();
  try {
    expect(UNSUPPORTED_FILESYSTEM_BEHAVIOR).toContain('automatic-writeback');
    expect(UNSUPPORTED_FILESYSTEM_BEHAVIOR).toContain('symlinks');

    const adapter = createFolderAdapter({
      baseDir: base.dir,
      client: workerClient,
    });
    const chunkedSnap = {
      ...workerSnap,
      async read(
        file: { path: string; offset?: number; length?: number },
        signal?: AbortSignal
      ) {
        return workerSnap.read({ ...file, length: 8 }, signal);
      },
    };
    const [toolA, toolB] = await Promise.all([
      adapter.materialize(chunkedSnap, [
        'src/api.ts',
        'src/app.ts',
        'src/empty.ts',
      ]),
      adapter.materialize(workerSnap, [
        'src/api.ts',
        'src/app.ts',
        'src/empty.ts',
      ]),
    ]);
    try {
      expect(toolA.root).not.toBe(toolB.root);
      expect(toolA.revision).toBe(workerSnap.checkpoint.revision);
      expect(toolA.binding).toMatchObject({
        tenant: 'acme',
        repo: 'web',
        workspace: workerSnap.workspace,
        checkpointId: workerSnap.checkpoint.id,
        checkpointName: 'ready',
        revision: workerSnap.checkpoint.revision,
      });
      expect(toolA.files.map((f) => f.path)).toEqual([
        'src/api.ts',
        'src/app.ts',
        'src/empty.ts',
      ]);
      expect(readFileSync(join(toolA.root, 'src/empty.ts'), 'utf8')).toBe('');
      expect(readFileSync(join(toolA.root, 'src/api.ts'), 'utf8')).toContain(
        'return 2'
      );
      expect(toolB.files.map((f) => f.path)).toEqual([
        'src/api.ts',
        'src/app.ts',
        'src/empty.ts',
      ]);
      expect(statSync(toolA.root).mode & 0o777).toBe(0o700);

      // Mutating tool A's local file does not affect tool B or the remote snapshot.
      writeFileSync(join(toolA.root, 'src/api.ts'), 'mutated locally\n');
      expect(readFileSync(join(toolB.root, 'src/api.ts'), 'utf8')).toContain(
        'return 2'
      );
      expect(
        text((await ownerSnap.read({ path: 'src/api.ts' })).files[0]?.bytes)
      ).toContain('return 2');
    } finally {
      await toolA.dispose();
      await toolB.dispose();
      await toolA.dispose(); // idempotent
    }
    expect(readdirSync(base.dir)).toEqual([]);
  } finally {
    base.cleanup();
  }
});

test('THA-114: denied, colliding, missing, tampered, and failed materializations leave no exposed directory', async () => {
  const { ownerSnap, workerSnap, workerClient, workerOpts } =
    await setupSnapshot();
  const base = tempDir();
  try {
    const adapter = createFolderAdapter({
      baseDir: base.dir,
      client: workerClient,
    });
    // Missing execute authority refuses before exposing anything.
    const readOnlyClient = new WorkspaceClient({
      ...workerOpts,
      fetch: async (req) => {
        if (req.url.endsWith('/session')) {
          return new Response(
            JSON.stringify({ error: 'scope_denied', message: 'no execute' }),
            { status: 403 }
          );
        }
        return workerOpts.fetch!(req);
      },
    });
    const noExecAdapter = createFolderAdapter({
      baseDir: base.dir,
      client: readOnlyClient,
    });
    // Corrupted bytes from a broken transport fail content ID verification.
    const corruptSnap = {
      ...workerSnap,
      async read(file: { path: string; offset?: number }) {
        const res = await workerSnap.read(file);
        const first = res.files[0];
        if (first?.bytes == null) return res;
        return {
          ...res,
          files: [{ ...first, bytes: new TextEncoder().encode('tampered!') }],
        };
      },
    };
    const abort = new AbortController();
    abort.abort();

    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        'empty path list',
        () => adapter.materialize(workerSnap, []),
        'malformed',
      ],
      [
        'duplicate path',
        () => adapter.materialize(workerSnap, ['src/api.ts', 'src/api.ts']),
        'malformed',
      ],
      [
        'unsafe .git segment',
        () => adapter.materialize(workerSnap, ['.git/config']),
        'malformed',
      ],
      [
        'case collision',
        () => adapter.materialize(workerSnap, ['src/api.ts', 'src/API.ts']),
        'conflict',
      ],
      [
        'file vs dir collision',
        () => adapter.materialize(workerSnap, ['src/api', 'src/api/x.ts']),
        'conflict',
      ],
      [
        'denied path',
        () => adapter.materialize(workerSnap, ['src/api.ts', 'docs/secret.md']),
        'scope_denied',
      ],
      [
        'path outside execute credential scope',
        () => adapter.materialize(ownerSnap, ['docs/secret.md']),
        'scope_denied',
      ],
      [
        'mismatched adapter target override',
        () =>
          createFolderAdapter({
            baseDir: base.dir,
            client: workerClient,
            target: { tenant: 'acme', repo: 'other' },
          }).materialize(workerSnap, ['src/api.ts']),
        'scope_denied',
      ],
      [
        'missing file',
        () => adapter.materialize(workerSnap, ['src/missing.ts']),
        'not_found',
      ],
      [
        'missing execute authority',
        () => noExecAdapter.materialize(workerSnap, ['src/api.ts']),
        'scope_denied',
      ],
      [
        'tampered transfer bytes',
        () => adapter.materialize(corruptSnap, ['src/api.ts']),
        'invalid_record',
      ],
      [
        'maxBytes exceeded',
        () =>
          createFolderAdapter({
            baseDir: base.dir,
            maxBytes: 4,
          }).materialize(workerSnap, ['src/api.ts']),
        'too_large',
      ],
    ];
    const failed: string[] = [];
    for (const [label, run, code] of refusals) {
      try {
        await refused(run, code);
      } catch {
        failed.push(label);
      }
    }
    expect(failed).toEqual([]);
    let aborted = false;
    try {
      await adapter.materialize(workerSnap, ['src/api.ts'], {
        signal: abort.signal,
      });
    } catch {
      aborted = true;
    }
    expect(aborted).toBe(true);
    // Every failed attempt must have cleaned up its staging directory.
    expect(readdirSync(base.dir)).toEqual([]);
  } finally {
    base.cleanup();
  }
});
