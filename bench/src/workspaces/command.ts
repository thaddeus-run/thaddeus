import { FileBackend, S3Backend } from '@thaddeus.run/persist';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { WORK_ROOT } from '../fixtures/cache';
import { detectMachine } from '../machine';
import { type Host, UsageError } from '../record';
import {
  measureWorkspaces,
  unusableSize,
  type WorkspaceMeasureResult,
} from './measure';
import { measureWorkspacesVfs, type VfsMeasureResult } from './vfs';

// `bench workspaces`: the remote workspace measurement (THA-152) and opt-in
// `--vfs` virtual filesystem and materialization cost measurement (THA-114).

export const WORKSPACES_USAGE = `  bun src/cli.ts workspaces [--vfs] [--files N,N,...] [--size BYTES] [--repeats N]
                     [--cold-repeats N] [--workspaces N,N,...] [--depths N,N,...]
                     [--materialize N] [--s3 s3://bucket/prefix [--s3-endpoint URL]]
                     [--out file]
                     One agent opens workspaces on a migrated repository of each size
                     and reads and edits in them over HTTP on this machine. Times each
                     call warm and as the first call of a fresh service in this
                     process, and counts its bytes on the wire, its backend reads
                     and writes and the replay nonces it spends.
                     --vfs measures virtualStore, FolderAdapter materialization,
                     incremental storage/memory deltas across workspaces, and save
                     latency across journal depths.
                     --s3 uses a fresh sub-prefix of an existing bucket, with AWS_*
                     credentials`;

function intList(name: string, value: string, min: number): readonly number[] {
  const nums = value.split(',').map((text) => {
    if (text.trim() === '') {
      throw new UsageError(`--${name} takes whole numbers of ${min} or more`);
    }
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < min) {
      throw new UsageError(`--${name} takes whole numbers of ${min} or more`);
    }
    return n;
  });
  if (new Set(nums).size !== nums.length) {
    throw new UsageError(`--${name} takes each count once`);
  }
  return nums;
}

function positive(name: string, value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError(`--${name} takes a positive integer`);
  }
  return n;
}

export async function workspacesCommand(
  argv: readonly string[],
  host: Host
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      vfs: { type: 'boolean', default: false },
      files: { type: 'string' },
      size: { type: 'string' },
      repeats: { type: 'string' },
      'cold-repeats': { type: 'string' },
      workspaces: { type: 'string' },
      depths: { type: 'string' },
      materialize: { type: 'string' },
      s3: { type: 'string' },
      's3-endpoint': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  const vfsMode = values.vfs === true;
  if (values['s3-endpoint'] !== undefined && values.s3 === undefined) {
    throw new UsageError('--s3-endpoint needs --s3');
  }
  const match =
    values.s3 === undefined ? null : /^s3:\/\/([^/]+)\/?(.*)$/.exec(values.s3);
  if (values.s3 !== undefined && match === null) {
    throw new UsageError('--s3 takes an s3://bucket/prefix URL');
  }
  const sizes = intList(
    'files',
    values.files ?? (vfsMode ? '10000' : '100,1000'),
    vfsMode ? 1 : 100
  );
  // Refused here, before a repository is published and migrated: a size
  // the measured calls cannot run on.
  const size = positive('size', values.size, vfsMode ? 4096 : 2048);
  const repeats = positive('repeats', values.repeats, vfsMode ? 100 : 30);
  const coldRepeats = positive('cold-repeats', values['cold-repeats'], 5);
  const workspaceCounts =
    values.workspaces === undefined
      ? undefined
      : intList('workspaces', values.workspaces, 1);
  const journalDepths =
    values.depths === undefined
      ? undefined
      : intList('depths', values.depths, 0);
  const materializeCount =
    values.materialize === undefined
      ? undefined
      : positive('materialize', values.materialize, 1);
  const unusable = unusableSize(size);
  if (unusable !== null) throw new UsageError(`--size ${size}: ${unusable}`);
  mkdirSync(WORK_ROOT, { recursive: true });
  const work = mkdtempSync(join(WORK_ROOT, 'workspaces-'));
  const run = `workspaces-${Date.now().toString(36)}`;
  // Runs go beneath the given prefix, as a directory of it.
  const userPrefix =
    match === null || (match[2] ?? '') === ''
      ? ''
      : (match[2] ?? '').replace(/\/?$/, '/');
  const results: (WorkspaceMeasureResult | VfsMeasureResult)[] = [];
  try {
    for (const files of sizes) {
      // A fresh origin per size, so one repository's records never sit
      // beside another's.
      const originDir =
        match === null ? join(work, `origin-${files}`) : undefined;
      const origin =
        originDir !== undefined
          ? new FileBackend(originDir)
          : new S3Backend({
              bucket: match![1] ?? '',
              prefix: `${userPrefix}${run}/${files}/`,
              region: process.env.AWS_REGION ?? 'us-east-1',
              ...(values['s3-endpoint'] === undefined
                ? {}
                : { endpoint: values['s3-endpoint'] }),
              credentials: () =>
                Promise.resolve({
                  accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
                  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
                  ...(process.env.AWS_SESSION_TOKEN === undefined
                    ? {}
                    : { sessionToken: process.env.AWS_SESSION_TOKEN }),
                }),
            });
      const originName =
        match === null
          ? 'FileBackend'
          : `S3Backend ${values['s3-endpoint'] ?? 'AWS'} s3://${match[1]}/${userPrefix}${run}/${files}/`;
      results.push(
        vfsMode
          ? await measureWorkspacesVfs({
              files,
              size,
              repeats,
              coldRepeats,
              origin,
              ...(originDir === undefined ? {} : { originDir }),
              originName,
              ...(workspaceCounts === undefined ? {} : { workspaceCounts }),
              ...(journalDepths === undefined ? {} : { journalDepths }),
              ...(materializeCount === undefined ? {} : { materializeCount }),
              materializeDir: join(work, `materialize-${files}`),
              log: host.log,
            })
          : await measureWorkspaces({
              files,
              size,
              repeats,
              coldRepeats,
              origin,
              local: new FileBackend(join(work, `pending-${files}`)),
              originName,
              log: host.log,
            })
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const { sha, short } = host.commit();
  const machine = vfsMode
    ? detectMachine(host.machineId ?? 'local', {
        probe: host.probe,
        machinesDir: host.machinesDir,
      })
    : undefined;
  const out =
    values.out === undefined
      ? join(
          host.outDir,
          `workspaces-${vfsMode ? 'vfs-' : ''}${(results[0]?.startedAt ?? '').slice(0, 10)}-${short}-${match === null ? 'file' : 's3'}.json`
        )
      : resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        commit: sha,
        ...(machine === undefined ? {} : { machine }),
        runs: results,
      },
      null,
      2
    )}\n`
  );
  host.log(`wrote ${out}`);
  return 0;
}
