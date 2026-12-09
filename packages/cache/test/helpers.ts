import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const bytes = (text: string): Uint8Array =>
  new TextEncoder().encode(text);
export const text = (data: Uint8Array): string =>
  new TextDecoder().decode(data);

export const address = (data: Uint8Array): string => bytesToHex(blake3(data));

/** A content-addressed name for `data`, as `obj/<blake3>`. */
export const nameOf = (data: Uint8Array): string => `obj/${address(data)}`;

/** Accepts only `obj/<blake3 of the bytes>`, as a content-addressed store would. */
export function verifyAddressed(name: string, data: Uint8Array): boolean {
  return name === nameOf(data);
}

/**
 * An origin that holds objects by name and counts what it is asked for.
 * `gate` holds every read until it resolves, so a test can line callers up.
 */
export class Origin {
  readonly objects: Map<string, Uint8Array> = new Map();
  reads: number = 0;
  bytes: number = 0;
  gate: Promise<void> | undefined;
  failWith: Error | undefined;

  add(content: string): { name: string; data: Uint8Array } {
    const data = bytes(content);
    const name = nameOf(data);
    this.objects.set(name, data);
    return { name, data };
  }

  readonly source = async (name: string): Promise<Uint8Array | undefined> => {
    this.reads += 1;
    if (this.gate !== undefined) await this.gate;
    if (this.failWith !== undefined) throw this.failWith;
    const data = this.objects.get(name);
    if (data !== undefined) this.bytes += data.byteLength;
    return data?.slice();
  };
}

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-cache-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Every entry file under a cache directory, with its path and bytes. */
export function entryFiles(dir: string): { path: string; data: Buffer }[] {
  const root = join(dir, 'v1');
  const out: { path: string; data: Buffer }[] = [];
  for (const shard of readdirSync(root)) {
    if (shard === 'staging') continue;
    for (const name of readdirSync(join(root, shard))) {
      const path = join(root, shard, name);
      if (statSync(path).isFile()) out.push({ path, data: readFileSync(path) });
    }
  }
  return out;
}

/** Every file name and byte under `dir`, for scanning. */
export function everything(dir: string): { names: string[]; data: Buffer[] } {
  const names: string[] = [];
  const data: Buffer[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      names.push(path);
      if (statSync(path).isDirectory()) walk(path);
      else data.push(readFileSync(path));
    }
  };
  walk(dir);
  return { names, data };
}

/** A promise and the function that resolves it. */
export function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
