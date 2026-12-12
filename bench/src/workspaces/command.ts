import { FileBackend, S3Backend } from '@thaddeus.run/persist';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { WORK_ROOT } from '../fixtures/cache';
import { type Host, UsageError } from '../record';
import {
  measureWorkspaces,
  unusableSize,
  type WorkspaceMeasureResult,
} from './measure';

// `bench workspaces`: the remote workspace measurement (THA-152). It writes
// what each workspace call costs, at each repository size, to a JSON file.

export const WORKSPACES_USAGE = `  bun src/cli.ts workspaces [--files N,N,...] [--size BYTES] [--repeats N]
                     [--cold-repeats N] [--s3 s3://bucket/prefix [--s3-endpoint URL]]
                     [--out file]
                     One agent opens workspaces on a migrated repository of each size
                     and reads and edits in them over HTTP on this machine. Times each
                     call warm and as the first call of a fresh service in this
                     process, and counts its bytes on the wire, its backend reads
                     and writes and the replay nonces it spends.
                     --s3 uses a fresh sub-prefix of an existing bucket, with AWS_*
                     credentials`;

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
      files: { type: 'string' },
      size: { type: 'string' },
      repeats: { type: 'string' },
      'cold-repeats': { type: 'string' },
      s3: { type: 'string' },
      's3-endpoint': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (values['s3-endpoint'] !== undefined && values.s3 === undefined) {
    throw new UsageError('--s3-endpoint needs --s3');
  }
  const match =
    values.s3 === undefined ? null : /^s3:\/\/([^/]+)\/?(.*)$/.exec(values.s3);
  if (values.s3 !== undefined && match === null) {
    throw new UsageError('--s3 takes an s3://bucket/prefix URL');
  }
  const sizes = (values.files ?? '100,1000').split(',').map((text) => {
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < 100) {
      throw new UsageError('--files takes whole numbers of 100 or more');
    }
    return n;
  });
  // Each count gets its own backend, named by the count.
  if (new Set(sizes).size !== sizes.length) {
    throw new UsageError('--files takes each count once');
  }
  // Refused here, before a repository is published and migrated: a size
  // the measured calls cannot run on.
  const size = positive('size', values.size, 2048);
  const repeats = positive('repeats', values.repeats, 30);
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
  const results: WorkspaceMeasureResult[] = [];
  try {
    for (const files of sizes) {
      // A fresh origin per size, so one repository's records never sit
      // beside another's.
      const origin =
        match === null
          ? new FileBackend(join(work, `origin-${files}`))
          : new S3Backend({
              bucket: match[1] ?? '',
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
      results.push(
        await measureWorkspaces({
          files,
          size,
          repeats,
          coldRepeats: positive('cold-repeats', values['cold-repeats'], 5),
          origin,
          local: new FileBackend(join(work, `pending-${files}`)),
          originName:
            match === null
              ? 'FileBackend'
              : `S3Backend ${values['s3-endpoint'] ?? 'AWS'} s3://${match[1]}/${userPrefix}${run}/${files}/`,
          log: host.log,
        })
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const { sha, short } = host.commit();
  const out =
    values.out === undefined
      ? join(
          host.outDir,
          `workspaces-${(results[0]?.startedAt ?? '').slice(0, 10)}-${short}-${match === null ? 'file' : 's3'}.json`
        )
      : resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({ commit: sha, runs: results }, null, 2)}\n`
  );
  host.log(`wrote ${out}`);
  return 0;
}
