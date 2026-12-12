import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

import { LocalCacheKey, ObjectCache } from '../../src';

const [dir, keyHex, countText, sizeText] = process.argv.slice(2);
if (dir === undefined || keyHex === undefined) throw new Error('usage');
const [count, size] = [Number(countText), Number(sizeText)];
const obj = (i: number): Uint8Array => new Uint8Array(size).fill(i);
const names = new Map(
  Array.from({ length: count }, (_, i) => [
    `obj/${bytesToHex(blake3(obj(i)))}`,
    i,
  ])
);
const cache = await ObjectCache.open({
  source: (n) => {
    const i = names.get(n);
    return Promise.resolve(i === undefined ? undefined : obj(i));
  },
  verify: (n, d) => n === `obj/${bytesToHex(blake3(d))}`,
  memoryBytes: 0,
  disk: {
    dir,
    maxBytes: 1 << 30,
    cipher: LocalCacheKey.fromBytes(hexToBytes(keyHex)),
  },
});
process.stdout.write('ready\n');
for (const name of names.keys()) {
  await cache.get(name);
  await cache.flush();
}
await cache.close();
