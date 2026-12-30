import { proveAction } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import {
  createWorkspaceHandler,
  openSession,
  virtualStore,
  type Workcopy,
  WorkspaceClient,
} from '@thaddeus.run/workspace';
import { createFolderAdapter } from '@thaddeus.run/workspace/folder';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { percentile } from '../stats';
import {
  type CallResult,
  fileText,
  type Origin,
  type OriginCount,
  pathOf,
  seedMigratedRepo,
  unusableSize,
} from './measure';

export interface VfsMeasureOptions {
  /** Number of files in the shared base repository. */
  readonly files: number;
  /** Byte length of each file. */
  readonly size: number;
  /** Warm call sample count. */
  readonly repeats: number;
  /** Cold call sample count (fresh service per sample). */
  readonly coldRepeats: number;
  /** Fresh storage backend. */
  readonly origin: Origin;
  /** Directory backing `origin` when on FileBackend, for allocated disk stats. */
  readonly originDir?: string;
  readonly originName: string;
  /** Workspace counts for incremental scaling measurement. */
  readonly workspaceCounts?: readonly number[];
  /** Journal depths for save latency measurement. */
  readonly journalDepths?: readonly number[];
  /** Number of files materialized per tool run. */
  readonly materializeCount?: number;
  /** Base directory for materialized tool folders. */
  readonly materializeDir?: string;
  readonly log: (line: string) => void;
}

export interface StorageSnapshot {
  readonly contentObjects: number;
  readonly factsObjects: number;
  readonly workspaceMetadataObjects: number;
  readonly otherObjects: number;
  readonly totalRecords: number;
  readonly logicalBytes: number;
  readonly allocatedDiskBytes: number | null;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
}

export interface StorageDelta {
  readonly contentObjects: number;
  readonly factsObjects: number;
  readonly workspaceMetadataObjects: number;
  readonly otherObjects: number;
  readonly totalRecords: number;
  readonly logicalBytes: number;
  readonly allocatedDiskBytes: number | null;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
}

export interface ScalingMilestone {
  readonly workspaces: number;
  readonly storage: StorageSnapshot;
  readonly deltaFromBaseline: StorageDelta;
  readonly deltaFromCheckout?: StorageDelta;
}

export interface JournalDepthResult {
  readonly depth: number;
  readonly calls: number;
  readonly ms: { p50: number; p95: number; max: number; mean: number };
  readonly wire: { requestBytes: number; responseBytes: number };
  readonly origin: OriginCount;
}

export interface MaterializationSummary {
  readonly files: number;
  readonly logicalBytes: number;
  readonly allocatedDiskBytes: number;
}

export interface ConcurrentToolsResult {
  readonly workers: number;
  readonly filesPerWorker: number;
  readonly ms: number;
  readonly isolated: boolean;
  readonly cleanedUp: boolean;
}

export interface VfsMeasureResult {
  readonly mode: 'vfs';
  readonly files: number;
  readonly size: number;
  readonly origin: string;
  readonly startedAt: string;
  readonly repository: { readonly records: number; readonly bytes: number };
  readonly revisionBytes: number;
  readonly scaling: {
    readonly baseline: StorageSnapshot;
    readonly afterCheckout: readonly ScalingMilestone[];
    readonly afterDistinctEdit: readonly ScalingMilestone[];
  };
  readonly materialization: MaterializationSummary;
  readonly journalDepths: readonly JournalDepthResult[];
  readonly concurrentTools: ConcurrentToolsResult;
  readonly calls: readonly CallResult[];
}

const round = (n: number): number => Math.round(n * 1000) / 1000;
const whole = (n: number): number => Math.round(n * 10) / 10;

// Walk a directory tree and sum logical file bytes and filesystem-allocated
// 512-byte blocks (`stat.blocks * 512`) without loading file contents.
function walkDiskUsage(root: string): {
  logicalBytes: number;
  allocatedBytes: number;
} {
  let logicalBytes = 0;
  let allocatedBytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const info = statSync(full);
        logicalBytes += info.size;
        allocatedBytes += info.blocks * 512;
      }
    }
  }
  return { logicalBytes, allocatedBytes };
}

function diffStorage(
  after: StorageSnapshot,
  before: StorageSnapshot
): StorageDelta {
  return {
    contentObjects: after.contentObjects - before.contentObjects,
    factsObjects: after.factsObjects - before.factsObjects,
    workspaceMetadataObjects:
      after.workspaceMetadataObjects - before.workspaceMetadataObjects,
    otherObjects: after.otherObjects - before.otherObjects,
    totalRecords: after.totalRecords - before.totalRecords,
    logicalBytes: after.logicalBytes - before.logicalBytes,
    allocatedDiskBytes:
      after.allocatedDiskBytes === null || before.allocatedDiskBytes === null
        ? null
        : after.allocatedDiskBytes - before.allocatedDiskBytes,
    rssBytes: after.rssBytes - before.rssBytes,
    heapUsedBytes: after.heapUsedBytes - before.heapUsedBytes,
  };
}

// Track cumulative logical byte totals incrementally by key so scaling checks
// across 1,000 workspaces do not re-read every base object on each milestone.
function createStorageInspector(origin: Origin, originDir?: string) {
  const knownBytes = new Map<string, number>();
  return async (): Promise<StorageSnapshot> => {
    if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
      Bun.gc(true);
    }
    const keys = await origin.list('trusted/');
    let contentObjects = 0;
    let factsObjects = 0;
    let workspaceMetadataObjects = 0;
    let otherObjects = 0;
    let logicalBytes = 0;
    for (const key of keys) {
      if (key.includes('/content/')) contentObjects += 1;
      else if (key.includes('/content-facts/')) factsObjects += 1;
      else if (key.includes('/workspace/') || key.includes('/workspace-of/'))
        workspaceMetadataObjects += 1;
      else otherObjects += 1;
      let size = knownBytes.get(key);
      if (size === undefined) {
        size = (await origin.get(key))?.byteLength ?? 0;
        knownBytes.set(key, size);
      }
      logicalBytes += size;
    }
    const allocatedDiskBytes =
      originDir === undefined ? null : walkDiskUsage(originDir).allocatedBytes;
    const mem = process.memoryUsage();
    return {
      contentObjects,
      factsObjects,
      workspaceMetadataObjects,
      otherObjects,
      totalRecords: keys.length,
      logicalBytes,
      allocatedDiskBytes,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
    };
  };
}

/**
 * Measures THA-114 VFS workloads over HTTP on a migrated repository:
 * incremental storage and memory deltas across many workspaces, warm and cold
 * VFS/materialization timings, save latency across journal depths, and
 * concurrent isolated tool materialization.
 */
export async function measureWorkspacesVfs(
  options: VfsMeasureOptions
): Promise<VfsMeasureResult> {
  const { log, files, size, repeats, coldRepeats } = options;
  const unusable = unusableSize(size);
  if (unusable !== null) throw new Error(unusable);
  const workspaceCounts = [...(options.workspaceCounts ?? [1, 100, 1000])].sort(
    (a, b) => a - b
  );
  const journalDepths = [...(options.journalDepths ?? [0, 10, 100, 1000])].sort(
    (a, b) => a - b
  );
  const materializeCount = Math.min(options.materializeCount ?? 100, files);
  const startedAt = new Date().toISOString();
  const encoder = new TextEncoder();

  const seeded = await seedMigratedRepo({
    files,
    size,
    origin: options.origin,
    originName: options.originName,
    log,
    scopes: ['read', 'edit', 'execute', 'integrate'],
  });
  const { owner, counted, authorityDid, open } = seeded;
  const inspectStorage = createStorageInspector(
    options.origin,
    options.originDir
  );

  let current = await open();
  let handler = createWorkspaceHandler({
    authority: current.authority,
    workspaces: current.workspaces,
  });
  const wire = { requestBytes: 0, responseBytes: 0 };
  const server = Bun.serve({
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    fetch: async (request) => {
      const body = new Uint8Array(await request.arrayBuffer());
      wire.requestBytes += body.byteLength;
      const response = await handler(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body,
        })
      );
      const answer = new Uint8Array(await response.arrayBuffer());
      wire.responseBytes += answer.byteLength;
      return new Response(answer, {
        status: response.status,
        headers: response.headers,
      });
    },
  });
  const restart = async (): Promise<void> => {
    current = await open();
    handler = createWorkspaceHandler({
      authority: current.authority,
      workspaces: current.workspaces,
    });
  };
  const url = `http://localhost:${server.port}/acme`;
  const ownedMatDir = options.materializeDir === undefined;
  const matBase =
    options.materializeDir ?? mkdtempSync(join(tmpdir(), 'thaddeus-vfs-mat-'));
  mkdirSync(matBase, { recursive: true });

  try {
    const agentKey = Identity.create();
    const session = await openSession({
      url,
      tenant: 'acme',
      service: authorityDid,
      principal: owner,
      subject: agentKey.did,
      grants: [
        {
          repo: 'web',
          scopes: ['read', 'edit', 'execute', 'integrate'],
          paths: ['**'],
        },
      ],
      ttlMs: 60 * 60 * 1000,
    });
    const clientOptions = {
      url,
      tenant: 'acme',
      repo: 'web',
      key: agentKey,
      token: session.token,
    };
    const agent = new WorkspaceClient(clientOptions);
    const repo = await virtualStore(clientOptions).open('acme/web');
    const adapter = createFolderAdapter({ baseDir: matBase, client: agent });

    interface Sample {
      readonly ms: number;
      readonly wire: { requestBytes: number; responseBytes: number };
      readonly origin: OriginCount;
    }
    const sample = async (one: () => Promise<unknown>): Promise<Sample> => {
      const wireBefore = { ...wire };
      const originBefore = counted.snapshot();
      const started = performance.now();
      await one();
      const ms = performance.now() - started;
      const after = counted.snapshot();
      return {
        ms,
        wire: {
          requestBytes: wire.requestBytes - wireBefore.requestBytes,
          responseBytes: wire.responseBytes - wireBefore.responseBytes,
        },
        origin: {
          gets: after.gets - originBefore.gets,
          getBytes: after.getBytes - originBefore.getBytes,
          puts: after.puts - originBefore.puts,
          putBytes: after.putBytes - originBefore.putBytes,
          lists: after.lists - originBefore.lists,
          nonces: after.nonces - originBefore.nonces,
        },
      };
    };
    const toStats = (samples: readonly Sample[]) => {
      const count = samples.length;
      const mean = (pick: (s: Sample) => number): number =>
        whole(samples.reduce((sum, s) => sum + pick(s), 0) / count);
      const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
      return {
        calls: count,
        ms: {
          p50: round(percentile(sorted, 50)),
          p95: round(percentile(sorted, 95)),
          max: round(sorted.at(-1) ?? 0),
          mean: round(sorted.reduce((a, b) => a + b, 0) / count),
        },
        wire: {
          requestBytes: mean((s) => s.wire.requestBytes),
          responseBytes: mean((s) => s.wire.responseBytes),
        },
        origin: {
          gets: mean((s) => s.origin.gets),
          getBytes: mean((s) => s.origin.getBytes),
          puts: mean((s) => s.origin.puts),
          putBytes: mean((s) => s.origin.putBytes),
          lists: mean((s) => s.origin.lists),
          nonces: mean((s) => s.origin.nonces),
        },
      };
    };

    // 1. Incremental storage and memory deltas across 1, 100, 1000 workspaces.
    // Settle GC after migration before sampling baseline RSS/heap.
    await restart();
    if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
      Bun.gc(true);
      await new Promise((r) => setTimeout(r, 50));
      Bun.gc(true);
    }
    const baseline = await inspectStorage();
    const scaled: Workcopy[] = [];
    const afterCheckout: ScalingMilestone[] = [];
    const checkoutByCount = new Map<number, StorageSnapshot>();
    for (const target of workspaceCounts) {
      while (scaled.length < target) {
        const i = scaled.length;
        scaled.push(
          await repo.checkout(
            { view: 'main' },
            { copyOnWrite: true, retry: `scale-open-${i}` }
          )
        );
      }
      const snap = await inspectStorage();
      checkoutByCount.set(target, snap);
      const delta = diffStorage(snap, baseline);
      afterCheckout.push({
        workspaces: target,
        storage: snap,
        deltaFromBaseline: delta,
      });
      log(
        `vfs: checkout ${target} ws  +content=${delta.contentObjects}  +meta=${delta.workspaceMetadataObjects}  +logical=${delta.logicalBytes} B  +disk=${delta.allocatedDiskBytes ?? 'n/a'} B  +rss=${delta.rssBytes} B`
      );
    }

    const afterDistinctEdit: ScalingMilestone[] = [];
    const fullCheckoutSnap =
      checkoutByCount.get(workspaceCounts.at(-1) ?? 0) ?? baseline;
    let edited = 0;
    for (const target of workspaceCounts) {
      while (edited < target) {
        const wc = scaled[edited];
        const body = encoder.encode(
          fileText(edited, size).replace(`f${edited}`, `ws_${edited}_distinct`)
        );
        await wc.write(`src/ws/edit-${edited}.ts`, body, {
          retry: `scale-edit-${edited}`,
          expect: wc.at,
        });
        edited += 1;
      }
      const snap = await inspectStorage();
      const deltaFromBaseline = diffStorage(snap, baseline);
      const deltaFromCheckout = diffStorage(snap, fullCheckoutSnap);
      afterDistinctEdit.push({
        workspaces: target,
        storage: snap,
        deltaFromBaseline,
        deltaFromCheckout,
      });
      log(
        `vfs: 1 distinct edit x ${target} ws  +content=${deltaFromCheckout.contentObjects}  +facts=${deltaFromCheckout.factsObjects}  +meta=${deltaFromCheckout.workspaceMetadataObjects}  +disk=${deltaFromCheckout.allocatedDiskBytes ?? 'n/a'} B  +rss=${deltaFromCheckout.rssBytes} B`
      );
    }
    scaled.length = 0;

    // 2. Cold and warm VFS and FolderAdapter workloads.
    const calls: CallResult[] = [];
    const recordCall = (
      name: string,
      state: CallResult['state'],
      samples: readonly Sample[]
    ): void => {
      const stats = toStats(samples);
      calls.push({ name, state, ...stats });
      log(
        `vfs: ${`${name} (${state})`.padEnd(32)} p50 ${String(stats.ms.p50).padStart(8)} ms  p95 ${String(stats.ms.p95).padStart(8)} ms  origin ${stats.origin.gets} gets ${stats.origin.puts} puts`
      );
    };
    const measure = async (
      name: string,
      state: CallResult['state'],
      count: number,
      one: (i: number) => Promise<unknown>,
      before?: (i: number) => Promise<void>
    ): Promise<void> => {
      const samples: Sample[] = [];
      for (let i = 0; i < count; i += 1) {
        await before?.(i);
        samples.push(await sample(() => one(i)));
      }
      recordCall(name, state, samples);
    };

    const prepared = await repo.checkout(
      { view: 'main' },
      { copyOnWrite: true, retry: 'vfs-prepared' }
    );
    await prepared.write(
      'src/vfs-prepared.ts',
      encoder.encode(fileText(0, size).replace('f0', 'vfs_prepared')),
      { retry: 'vfs-prepared-edit', expect: prepared.at }
    );
    const preparedAt1 = await repo.workcopy(prepared.workspace);
    const { snapshot: preparedSnap } = await preparedAt1.snapshot('ready', {
      retry: 'vfs-prepared-cp',
      expect: preparedAt1.at,
    });
    const selectedPaths = Array.from({ length: materializeCount }, (_, i) =>
      pathOf(i)
    );
    const mid = Math.floor(files / 2);

    await measure(
      'vfs checkout',
      'cold',
      coldRepeats,
      (i) =>
        repo.checkout(
          { view: 'main' },
          { copyOnWrite: true, retry: `vfs-cold-co-${i}` }
        ),
      restart
    );
    await measure(
      'vfs read 1 base file',
      'cold',
      coldRepeats,
      (i) => preparedAt1.read({ path: pathOf((mid + i) % files) }),
      restart
    );
    await measure(
      'vfs snapshot read 1 file',
      'cold',
      coldRepeats,
      async (i) => {
        const snap = await repo.snapshot(prepared.workspace, 'ready');
        await snap.read({ path: pathOf((mid + i) % files) });
      },
      restart
    );
    await measure(
      `folder materialize ${materializeCount} files`,
      'cold',
      coldRepeats,
      async () => {
        const snap = await repo.snapshot(prepared.workspace, 'ready');
        const folder = await adapter.materialize(snap, selectedPaths);
        await folder.dispose();
      },
      restart
    );

    // Warm runs on a fresh resident service.
    await restart();
    const warmWc = await repo.checkout(
      { view: 'main' },
      { copyOnWrite: true, retry: 'vfs-warm-base' }
    );
    await warmWc.read({ path: pathOf(0) });
    const warmSnap = await repo.snapshot(prepared.workspace, 'ready');
    await warmSnap.read({ path: pathOf(0) });

    await measure('vfs checkout', 'warm', repeats, (i) =>
      repo.checkout(
        { view: 'main' },
        { copyOnWrite: true, retry: `vfs-warm-co-${i}` }
      )
    );
    await measure('vfs read 1 base file', 'warm', repeats, (i) =>
      warmWc.read({ path: pathOf((i * 7 + 1) % files) })
    );
    await measure('vfs list 100', 'warm', repeats, () =>
      warmWc.list({ limit: 100 })
    );
    const grepRepeats = Math.min(repeats, 20);
    await measure('vfs grep 100 files', 'warm', grepRepeats, () =>
      warmWc.grep('export const', { prefix: 'src/d0000/' })
    );
    await measure('vfs snapshot read 1 file', 'warm', repeats, (i) =>
      warmSnap.read({ path: pathOf((i * 7 + 1) % files) })
    );
    const cpRepeats = Math.min(repeats, 20);
    await measure('vfs snapshot create', 'warm', cpRepeats, (i) =>
      warmWc.snapshot(`cp-${i}`, {
        retry: `vfs-warm-cp-${i}`,
        expect: warmWc.at,
      })
    );

    // Measure folder materialization setup and cleanup separately.
    const matRepeats = Math.min(repeats, 20);
    const setupSamples: Sample[] = [];
    const cleanupSamples: Sample[] = [];
    let materializedLogicalBytes = 0;
    let materializedAllocatedDiskBytes = 0;
    for (let i = 0; i < matRepeats; i += 1) {
      let folder: Awaited<ReturnType<typeof adapter.materialize>> | undefined;
      setupSamples.push(
        await sample(async () => {
          folder = await adapter.materialize(warmSnap, selectedPaths);
        })
      );
      if (i === 0 && folder !== undefined) {
        const usage = walkDiskUsage(folder.root);
        materializedLogicalBytes = usage.logicalBytes;
        materializedAllocatedDiskBytes = usage.allocatedBytes;
      }
      cleanupSamples.push(
        await sample(async () => {
          await folder!.dispose();
        })
      );
    }
    recordCall(
      `folder materialize ${materializeCount} setup`,
      'warm',
      setupSamples
    );
    recordCall(
      `folder materialize ${materializeCount} cleanup`,
      'warm',
      cleanupSamples
    );

    // 3. Concurrent tool runs against the same immutable checkpoint snapshot.
    const workers = 4;
    const filesPerWorker = Math.min(materializeCount, 10);
    const workerPaths = selectedPaths.slice(0, filesPerWorker);
    const concurrentStart = performance.now();
    const materialized = await Promise.all(
      Array.from({ length: workers }, () =>
        adapter.materialize(preparedSnap, workerPaths)
      )
    );
    const concurrentMs = round(performance.now() - concurrentStart);
    const roots = new Set(materialized.map((m) => m.root));
    const probePath = workerPaths[0];
    const originalProbe = readFileSync(
      join(materialized[1].root, probePath),
      'utf8'
    );
    writeFileSync(
      join(materialized[0].root, probePath),
      '// local tool 0 mutation\n'
    );
    const othersIntact = materialized
      .slice(1)
      .every(
        (m) => readFileSync(join(m.root, probePath), 'utf8') === originalProbe
      );
    const remoteProbe = new TextDecoder().decode(
      (await preparedSnap.read({ path: probePath })).files[0]?.bytes ??
        new Uint8Array()
    );
    const isolated =
      roots.size === workers && othersIntact && remoteProbe === originalProbe;
    await Promise.all(materialized.map((m) => m.dispose()));
    const cleanedUp = readdirSync(matBase).length === 0;
    const concurrentTools: ConcurrentToolsResult = {
      workers,
      filesPerWorker,
      ms: concurrentMs,
      isolated,
      cleanedUp,
    };
    log(
      `vfs: concurrent ${workers} tools x ${filesPerWorker} files in ${concurrentMs} ms  isolated=${isolated}  cleanedUp=${cleanedUp}`
    );

    // 4. Save latency across journal depths (0, 10, 100, 1000) on independent
    // workspaces, excluding preload setup from timing.
    const preloadPayloadA = encoder.encode(fileText(0, size));
    const preloadPayloadB = encoder.encode(
      fileText(0, size).replace('f0', 'f0_b')
    );
    const preloadAction = {
      scope: 'edit' as const,
      tenant: 'acme',
      repo: 'web',
      paths: ['**'],
    };
    const agentPreload = await current.authority.authorize(
      session.token,
      preloadAction,
      proveAction(agentKey, session.token, preloadAction)
    );

    const depthResults: JournalDepthResult[] = [];
    for (const depth of journalDepths) {
      const count =
        depth >= 1000
          ? Math.min(repeats, 5)
          : depth >= 100
            ? Math.min(repeats, 10)
            : Math.min(repeats, 20);
      const handles: Workcopy[] = [];
      for (let i = 0; i < count; i += 1) {
        const wc = await repo.checkout(
          { view: 'main' },
          { copyOnWrite: true, retry: `depth-${depth}-ws-${i}` }
        );
        // Preload through the real service API so every journal entry and
        // journal-parent marker is authentic, without paying HTTP overhead.
        if (depth > 0) {
          let seq = 0;
          let entry: string | null = null;
          for (let j = 0; j < depth; j += 1) {
            const saved = await current.workspaces.write(
              agentPreload,
              wc.workspace,
              {
                retry: `preload-${depth}-${i}-${j}`,
                expect: { seq, entry },
                edits: [
                  {
                    kind: 'write',
                    path: 'bench/preload.ts',
                    bytes: j % 2 === 0 ? preloadPayloadA : preloadPayloadB,
                  },
                ],
              }
            );
            seq = saved.seq;
            entry = saved.entry;
          }
        }
        handles.push(await repo.workcopy(wc.workspace));
      }
      const timedBody = encoder.encode(
        fileText(0, size).replace('f0', `depth_${depth}_timed`)
      );
      const samples: Sample[] = [];
      for (const [i, wc] of handles.entries()) {
        samples.push(
          await sample(() =>
            wc.write(`bench/timed-${depth}-${i}.ts`, timedBody, {
              retry: `depth-timed-${depth}-${i}`,
              expect: wc.at,
            })
          )
        );
      }
      const stats = toStats(samples);
      depthResults.push({ depth, ...stats });
      log(
        `vfs: save at depth ${String(depth).padStart(4)} (${count} ws)  p50 ${String(stats.ms.p50).padStart(8)} ms  p95 ${String(stats.ms.p95).padStart(8)} ms  origin ${stats.origin.gets} gets ${stats.origin.puts} puts`
      );
    }

    return {
      mode: 'vfs',
      files,
      size,
      origin: options.originName,
      startedAt,
      repository: seeded.repository,
      revisionBytes: seeded.revisionBytes,
      scaling: {
        baseline,
        afterCheckout,
        afterDistinctEdit,
      },
      materialization: {
        files: materializeCount,
        logicalBytes: materializedLogicalBytes,
        allocatedDiskBytes: materializedAllocatedDiskBytes,
      },
      journalDepths: depthResults,
      concurrentTools,
      calls,
    };
  } finally {
    await server.stop(true);
    if (ownedMatDir) rmSync(matBase, { recursive: true, force: true });
  }
}
