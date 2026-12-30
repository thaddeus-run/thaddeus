import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { expect, test } from 'bun:test';

import {
  checkpointId,
  checkpointKey,
  createWorkspaceHandler,
  proposalKey,
  STORING_OPS,
  virtualStore,
  WorkspaceClient,
  type WorkspaceClientOptions,
} from '../src';
import {
  bytes,
  editor,
  everything,
  migrated,
  refused,
  service,
  session,
  tempDir,
  text,
} from './helpers';

const TREE = {
  'src/api.ts': 'export function run() { return 1 }\n',
  'src/app.ts': "import { run } from './api';\nexport const out = run();\n",
  'docs/secret.md': 'private note\n',
};

async function fixture(useFile = false) {
  const tmp = useFile ? tempDir() : null;
  const backend = tmp === null ? undefined : new FileBackend(tmp.dir);
  const s = await service({ backend });
  const owner = Identity.create();
  const guest = Identity.create();
  await migrated(
    s,
    [
      { who: owner, grants: everything() },
      {
        who: guest,
        grants: [{ repo: 'web', scopes: ['read'], paths: ['src/**'] }],
      },
    ],
    [TREE]
  );
  let handler = createWorkspaceHandler(s);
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
  return {
    s,
    owner,
    guest,
    connect,
    async reopen() {
      const fresh = await s.reopen(
        tmp === null ? undefined : new FileBackend(tmp.dir)
      );
      handler = createWorkspaceHandler(fresh);
      return fresh;
    },
    cleanup: () => tmp?.cleanup(),
  };
}

test('THA-114: isolated workcopies pin live reads, guard writes, and replay lost replies', async () => {
  const env = await fixture();
  const opts = await env.connect(env.owner, everything());
  const store = virtualStore(opts);
  await refused(store.open('other/web'), 'scope_denied');
  const repo = await store.open('acme/web');

  const first = await repo.checkout(
    { view: 'main' },
    { copyOnWrite: true, retry: 'open-1' }
  );
  const second = await repo.checkout(
    { view: 'main' },
    { copyOnWrite: true, retry: 'open-2' }
  );
  expect(first.workspace).not.toBe(second.workspace);
  expect(first.at).toEqual({ seq: 0, entry: null });

  const initial = await first.read({ path: 'src/api.ts' });
  const contentId = initial.files[0]?.contentId;
  expect(contentId).toBeString();

  const patchFiles = [
    {
      path: 'src/api.ts',
      expect: contentId ?? undefined,
      edits: [{ find: 'return 1', replace: 'return 2' }],
    },
  ];
  const guard1 = { retry: 'edit-1', expect: first.at };
  // Drop the winning reply once, then replay from a fresh client with the saved guard.
  const dropOnce = virtualStore({
    ...opts,
    fetch: async (request) => {
      const response = await opts.fetch!(request);
      if (request.url.endsWith('/patch')) throw new Error('dropped reply');
      return response;
    },
  });
  const droppedRepo = await dropOnce.open('acme/web');
  const droppedView = await droppedRepo.workcopy(first.workspace);
  let droppedMessage = '';
  try {
    await droppedView.patch(patchFiles, guard1);
  } catch (error) {
    droppedMessage = (error as Error).message;
  }
  expect(droppedMessage).toBe('dropped reply');

  // Second checkout stays isolated on the shared base.
  const otherRead = await second.read({ path: 'src/api.ts' });
  expect(text(otherRead.files[0]?.bytes)).toContain('return 1');

  // Old handle rejects stale writes and stale live reads/list/grep.
  await refused(
    first.write('src/api.ts', bytes('stale'), {
      retry: 'edit-2',
      expect: first.at,
    }),
    'stale_write'
  );
  for (const staleCall of [
    () => first.read({ path: 'src/api.ts' }),
    () => first.list({ prefix: 'src/' }),
    () => first.grep('return', { prefix: 'src/' }),
  ]) {
    await refused(staleCall, 'stale_result');
  }

  // Reopen with a fresh client: replay with original guard succeeds with retried: true;
  // reusing the retry id with a newer expect fails with retry_reused.
  const freshRepo = await virtualStore(opts).open('acme/web');
  const resumed = await freshRepo.workcopy(first.workspace);
  await refused(
    resumed.patch(patchFiles, { retry: guard1.retry, expect: resumed.at }),
    'retry_reused'
  );
  const replayed = await resumed.patch(patchFiles, guard1);
  expect(replayed.retried).toBe(true);
  expect(replayed.seq).toBe(1);
  expect(replayed.entry).toBe(resumed.at.entry!);

  // Empty file creation and tombstone deletion.
  const emptySaved = await resumed.write('src/empty.ts', new Uint8Array(0), {
    retry: 'empty-1',
    expect: resumed.at,
  });
  const atEmpty = await freshRepo.workcopy(first.workspace);
  expect(atEmpty.at).toEqual({ seq: emptySaved.seq, entry: emptySaved.entry });
  const emptyRead = await atEmpty.read({ path: 'src/empty.ts' });
  expect(emptyRead.files[0]?.size).toBe(0);
  expect(emptyRead.files[0]?.bytes?.byteLength).toBe(0);

  await atEmpty.write('src/empty.ts', null, {
    retry: 'del-1',
    expect: atEmpty.at,
  });
  const afterDel = await freshRepo.workcopy(first.workspace);
  const gone = await afterDel.read({ path: 'src/empty.ts' });
  expect(gone.files[0]?.contentId).toBeNull();
  expect(
    (await afterDel.list({ prefix: 'src/' })).entries.map((e) => e.path)
  ).toEqual(['src/api.ts', 'src/app.ts']);
  const hits = await afterDel.grep('return 2', { prefix: 'src/' });
  expect(hits.matches.map((m) => m.path)).toEqual(['src/api.ts']);
});

test('THA-114: checkpoints survive edits, base updates, and restart, and enforce scope and integrity', async () => {
  const env = await fixture(true);
  try {
    const ownerOpts = await env.connect(env.owner, everything());
    const ownerClient = new WorkspaceClient(ownerOpts);
    const ownerRepo = await virtualStore(ownerOpts).open('acme/web');
    const view = await ownerRepo.checkout(
      { view: 'main' },
      { copyOnWrite: true, retry: 'cp-open' }
    );
    await view.patch(
      [
        {
          path: 'src/api.ts',
          edits: [{ find: 'return 1', replace: 'return 2' }],
        },
      ],
      { retry: 'cp-edit-1', expect: view.at }
    );
    const at1 = await ownerRepo.workcopy(view.workspace);
    const cpGuard = { retry: 'cp-1', expect: at1.at };
    const created = await at1.snapshot('candidate', cpGuard);
    expect(created.retried).toBe(false);
    const replayed = await at1.snapshot('candidate', cpGuard);
    expect(replayed.retried).toBe(true);
    expect(replayed.snapshot.checkpoint).toEqual(created.snapshot.checkpoint);

    // Further edit advances live workspace to return 3.
    await at1.patch(
      [
        {
          path: 'src/api.ts',
          edits: [{ find: 'return 2', replace: 'return 3' }],
        },
      ],
      { retry: 'cp-edit-2', expect: at1.at }
    );
    // Share read access to src/** with guest, then restart the service.
    await ownerClient.share(
      view.workspace,
      [{ did: env.guest.did, scopes: ['read'], paths: ['src/**'] }],
      0
    );
    await env.reopen();

    const guestOpts = await env.connect(
      env.guest,
      [{ repo: 'web', scopes: ['read'], paths: ['src/**'] }],
      { paths: ['src/**'] }
    );
    const guestRepo = await virtualStore(guestOpts).open('acme/web');
    const snap = await guestRepo.snapshot(view.workspace, 'candidate');
    expect(snap.checkpoint).toEqual(created.snapshot.checkpoint);
    expect(snap.at).toEqual(at1.at);
    const read = await snap.read({ path: 'src/api.ts' });
    expect(text(read.files[0]?.bytes)).toContain('return 2');
    const grep = await snap.grep('return 2', { prefix: 'src/' });
    expect(grep.matches.map((m) => m.path)).toEqual(['src/api.ts']);
    await refused(snap.read({ path: 'docs/secret.md' }), 'scope_denied');

    const page1 = await snap.list({ limit: 1 });
    expect(page1.entries.map((e) => e.path)).toEqual(['src/api.ts']);
    expect(page1.next).not.toBeNull();

    // Revoke guest share before page two; both list and read must fail.
    await ownerClient.share(view.workspace, [], 1);
    await refused(snap.list({ after: page1.next!, limit: 1 }), 'not_found');
    await refused(snap.read({ path: 'src/api.ts' }), 'not_found');

    // Workspace opened at version 0, updated to version 1, patched, and checkpointed.
    const empty = await ownerRepo.checkout(
      { view: 'main', version: 0 },
      { copyOnWrite: true, retry: 'v0-open' }
    );
    const advanced = await ownerClient.updateBase(empty.workspace, {
      retry: 'v0-advance',
      expect: empty.at,
    });
    expect(advanced.state).toBe('advanced');
    const atV1 = await ownerRepo.workcopy(empty.workspace);
    await atV1.patch(
      [
        {
          path: 'src/api.ts',
          edits: [{ find: 'return 1', replace: 'return 2' }],
        },
      ],
      { retry: 'v1-patch', expect: atV1.at }
    );
    const afterV1Patch = await ownerRepo.workcopy(empty.workspace);
    await afterV1Patch.snapshot('advanced', {
      retry: 'v1-cp',
      expect: afterV1Patch.at,
    });
    const reopenedV1 = await ownerRepo.snapshot(empty.workspace, 'advanced');
    expect(reopenedV1.base.version).toBe(1);
    expect(
      text((await reopenedV1.read({ path: 'src/api.ts' })).files[0]?.bytes)
    ).toContain('return 2');

    // Discarding a workspace retires live reads, while its named checkpoint remains readable.
    expect(STORING_OPS.has('snapshot')).toBe(false);
    await ownerClient.discard(empty.workspace, afterV1Patch.at);
    await refused(ownerRepo.workcopy(empty.workspace), 'not_found');
    const afterDiscard = await ownerRepo.snapshot(empty.workspace, 'advanced');
    expect(
      text((await afterDiscard.read({ path: 'src/api.ts' })).files[0]?.bytes)
    ).toContain('return 2');

    // Wrong caller-supplied checkpointId on a healthy store returns stale_result (not 500).
    await refused(
      ownerClient.snapshot(empty.workspace, {
        op: 'lookup',
        checkpoint: 'advanced',
        checkpointId: '0'.repeat(64),
      }),
      'stale_result'
    );

    // An unrelated damaged proposal record must not break read-only checkpoint snapshots.
    await env.s.backend.put(
      proposalKey('acme', 'web', empty.workspace, 1),
      encodeRecord({ v: 1, broken: true })
    );
    const despiteBadProposal = await ownerRepo.snapshot(
      empty.workspace,
      'advanced'
    );
    expect(
      text(
        (await despiteBadProposal.read({ path: 'src/api.ts' })).files[0]?.bytes
      )
    ).toContain('return 2');

    // Tamper stored checkpoint record so changes disagree with journal; must fail before any bytes.
    const key = checkpointKey('acme', 'web', view.workspace, 1);
    const raw = await env.s.backend.get(key);
    const record = decodeRecord(raw!) as Record<string, unknown>;
    const { id: _old, ...rest } = record;
    const body = {
      ...rest,
      changes: [],
      revision: view.base.revision,
    };
    await env.s.backend.put(
      key,
      encodeRecord({ ...body, id: checkpointId(body as never) })
    );
    await env.reopen();
    // Unauthorized caller still receives not_found instead of leaking store damage.
    await refused(guestRepo.snapshot(view.workspace, 'candidate'), 'not_found');
    await refused(
      ownerRepo.snapshot(view.workspace, 'candidate'),
      'invalid_record'
    );
    await refused(
      ownerRepo.snapshot(empty.workspace, 'missing'),
      'unknown_checkpoint'
    );
  } finally {
    env.cleanup();
  }
});

test('THA-114: symbol-only credentials and malformed VFS inputs are refused', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const owner = Identity.create();
  const sym = Identity.create();
  await migrated(s, [{ who: owner, grants: everything() }], [TREE]);
  const handler = createWorkspaceHandler(s);
  const ownerClient = new WorkspaceClient({
    url: 'http://localhost/acme',
    tenant: 'acme',
    repo: 'web',
    key: owner,
    token: await session(s, owner, { grants: everything() }),
    fetch: (request) => handler(request),
  });
  const ws = await ownerClient.create({ retry: 'sym-ws' });
  const targets = await ownerClient.editTargets(ws.id, 'src/api.ts');
  const symbolId = targets.file?.symbols[0]?.id;
  expect(symbolId).toBeString();
  const symbols = { ...targets.analyzer!, ids: [symbolId!] };
  const symToken = await session(s, sym, {
    via: owner,
    grants: [
      { repo: 'web', scopes: ['read', 'edit'], paths: ['src/**'], symbols },
    ],
  });
  const symStore = virtualStore({
    url: 'http://localhost/acme',
    tenant: 'acme',
    repo: 'web',
    key: sym,
    token: symToken,
    covered: { paths: ['src/**'], symbols },
    fetch: (request) => handler(request),
  });
  await refused(symStore.open('acme/web'), 'scope_denied');
  // Even direct client snapshot call with a symbol-only credential is refused by the server.
  const symClient = new WorkspaceClient({
    url: 'http://localhost/acme',
    tenant: 'acme',
    repo: 'web',
    key: sym,
    token: symToken,
    covered: { paths: ['src/**'], symbols },
    fetch: (request) => handler(request),
  });
  await ownerClient.checkpoint(ws.id, 'base', { retry: 'sym-cp' });
  await ownerClient.share(
    ws.id,
    [{ did: sym.did, scopes: ['read'], paths: ['src/**'] }],
    0
  );
  await refused(
    symClient.snapshot(ws.id, { op: 'lookup', checkpoint: 'base' }),
    'scope_denied'
  );

  // Refusal table for malformed VFS inputs.
  const repo = await virtualStore({
    url: 'http://localhost/acme',
    tenant: 'acme',
    repo: 'web',
    key: owner,
    token: await session(s, owner, { grants: editor() }),
    fetch: (request) => handler(request),
  }).open('acme/web');
  const wc = await repo.workcopy(ws.id);
  const bad: [string, () => Promise<unknown>, string][] = [
    [
      'checkout without copyOnWrite',
      () =>
        repo.checkout(
          { view: 'main' },
          { copyOnWrite: false as true, retry: 'x' }
        ),
      'malformed',
    ],
    [
      'write with missing guard expect',
      () =>
        wc.write('src/api.ts', bytes('x'), {
          retry: 'x',
          expect: undefined as never,
        }),
      'malformed',
    ],
    ['read traversal path', () => wc.read({ path: '../bad.ts' }), 'malformed'],
    [
      'snapshot unknown op',
      () =>
        ownerClient.snapshot(ws.id, {
          op: 'bogus' as 'lookup',
          checkpoint: 'base',
        }),
      'malformed',
    ],
  ];
  const failed: string[] = [];
  for (const [label, run, code] of bad) {
    try {
      await refused(run, code);
    } catch {
      failed.push(label);
    }
  }
  expect(failed).toEqual([]);
});
