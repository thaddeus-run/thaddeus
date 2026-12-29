import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const bootstrap = () => join(import.meta.dir, 'bootstrap.ts');
export const libraries = [
  '/lib64/ld-linux-x86-64.so.2',
  ...[
    'libc.so.6',
    'libdl.so.2',
    'libm.so.6',
    'libpthread.so.0',
    'libseccomp.so.2',
  ].map((name) => '/lib/x86_64-linux-gnu/' + name),
];

// The runner keeps its loaded launcher until restart. A checkout update
// must not let it claim the new launcher's identity. Workerd receives the
// runtime from the local stack and never reads the host filesystem.
const launcher =
  typeof Bun === 'undefined'
    ? undefined
    : createHash('sha256')
        .update(readFileSync(join(import.meta.dir, 'start.ts')))
        .digest('hex');

// The mounted files can change between jobs. Recheck them at launch,
// reading the Bun executable in bounded chunks.
export function workerRuntime() {
  const block = new Uint8Array(256 * 1024);
  const files = [bootstrap(), process.execPath, ...libraries];
  const hashes = files.map((path) => {
    const hash = createHash('sha256');
    const fd = openSync(path, 'r');
    try {
      for (;;) {
        const size = readSync(fd, block);
        if (size === 0) return hash.digest('hex');
        hash.update(block.subarray(0, size));
      }
    } finally {
      closeSync(fd);
    }
  });
  return [Bun.revision, launcher, ...hashes].join('/');
}
