// A process that fills an object cache directory with large entries until it
// is killed. The parent kills it with SIGKILL partway through a write, then
// opens the directory itself to check what the dead process left.
//
// argv: <cache dir> <hex key> <count> <size>
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

import { LocalCacheKey, ObjectCache } from '../../src';

const [dir, keyHex, countText, sizeText] = process.argv.slice(2);
if (dir === undefined || keyHex === undefined) throw new Error('usage');
const count = Number(countText);
const size = Number(sizeText);

// Object i is `size` bytes of the byte i, named by its blake3.
const objectOf = (i: number): Uint8Array => new Uint8Array(size).fill(i);
const names = new Map<string, number>();
for (let i = 0; i < count; i += 1) {
  names.set(`obj/${bytesToHex(blake3(objectOf(i)))}`, i);
}

const cache = await ObjectCache.open({
  source: async (name) => {
    const i = names.get(name);
    return i === undefined ? undefined : objectOf(i);
  },
  verify: (name, bytes) => name === `obj/${bytesToHex(blake3(bytes))}`,
  memoryBytes: 0,
  disk: {
    dir,
    maxBytes: 1024 * 1024 * 1024,
    cipher: LocalCacheKey.fromBytes(hexToBytes(keyHex)),
  },
});
process.stdout.write('ready\n');
for (const name of names.keys()) {
  await cache.get(name);
  await cache.flush();
}
process.stdout.write('done\n');
await cache.close();
