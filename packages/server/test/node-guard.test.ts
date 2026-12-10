import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import {
  type Backend,
  BackendError,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
  type ReplayNonceBackend,
} from '@thaddeus.run/store';
import type { Subprocess } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  guardNode,
  NODE_KEY_PREFIX,
  NodeRefusedError,
  type ProcessFacts,
  topologyVerdict,
} from '../src/node-guard';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-node-guard-'));
const children = new Set<Subprocess>();
afterAll(() => {
  for (const child of children) {
    child.kill('SIGCONT');
    child.kill('SIGKILL');
  }
  rmSync(tmp, { recursive: true, force: true });
});

const bytes = new TextEncoder().encode('value');
// Only Linux exposes the boot id and pid namespace a restart needs to prove
// a killed process gone without waiting.
const linuxFacts =
  existsSync('/proc/sys/kernel/random/boot_id') &&
  existsSync('/proc/self/ns/pid');
type Full = Backend & ReplayNonceBackend & ConditionalBackend;

// A MemoryBackend that claims a given conditional-write domain, or none.
function claiming(
  memory: MemoryBackend,
  domain: 'shared' | 'process' | 'none'
): Full {
  const plain = {
    get: (key: string) => memory.get(key),
    put: (key: string, value: Uint8Array) => memory.put(key, value),
    delete: (key: string) => memory.delete(key),
    list: (prefix: string) => memory.list(prefix),
    openScan: (prefix: string) => memory.openScan(prefix),
    consumeNonce: memory.consumeNonce.bind(memory),
  };
  if (domain === 'none') return plain as unknown as Full;
  return {
    ...plain,
    conditionalWrites: domain,
    getVersioned: (key) => memory.getVersioned(key),
    putIf: (key, value, expected) => memory.putIf(key, value, expected),
  };
}

// A node record as a server on another machine or kernel would leave it.
function foreignRecord(
  id: string,
  heartbeatMs: number,
  facts: Partial<ProcessFacts> & { startedAt?: string } = {}
): Uint8Array {
  return encodeRecord({
    kind: 'thaddeus-node',
    id,
    state: 'serving',
    beat: 7,
    heartbeatMs,
    host: 'gone-host',
    pid: 4_242,
    boot: 'another-boot',
    pidns: 'pid:[1]',
    startedAt: '2026-12-01T00:00:00.000Z',
    ...facts,
  });
}

// What a promise rejected with; fails the test if it resolved.
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(outcome instanceof Error)) throw new Error('expected a rejection');
  return outcome;
}

// Whether `lost` is still unsettled a moment from now.
async function stillHeld(guard: { lost: Promise<string> }): Promise<boolean> {
  const outcome = await Promise.race([
    guard.lost,
    Bun.sleep(20).then(() => 'held'),
  ]);
  return outcome === 'held';
}

async function nodeKeys(backend: Backend): Promise<string[]> {
  return [...(await backend.list(NODE_KEY_PREFIX))].sort();
}

// Who the tombstone at `key` says retired it, or undefined if there is none.
async function retiredBy(
  backend: Backend,
  key: string
): Promise<string | undefined> {
  const bytes = await backend.get(key);
  if (bytes === undefined) return undefined;
  return (decodeRecord(bytes) as { retiredBy?: string }).retiredBy;
}

describe('topologyVerdict', () => {
  test('refuses more than one node while the server orders writes in its own process', () => {
    const memory = new MemoryBackend();
    for (const backend of [memory, claiming(memory, 'shared')]) {
      const verdict = topologyVerdict('process', backend);
      expect(verdict.multiNode).toBe(false);
      expect(verdict.multiNode ? '' : verdict.reason).toContain(
        "orders each repository's writes in its own process"
      );
    }
  });

  test('allows more than one node only on a backend whose conditional writes are shared', () => {
    const memory = new MemoryBackend();
    expect(topologyVerdict('shared', claiming(memory, 'none'))).toEqual({
      multiNode: false,
      reason:
        'this backend has no conditional writes, so two servers on it would overwrite each other',
    });
    expect(topologyVerdict('shared', memory)).toEqual({
      multiNode: false,
      reason:
        "this backend's conditional writes are atomic only within one process, so two servers on it would overwrite each other",
    });
    expect(topologyVerdict('shared', claiming(memory, 'shared'))).toEqual({
      multiNode: true,
    });
  });
});

describe('guardNode', () => {
  test('a lone server writes its record, serves, and deletes the record on release', async () => {
    const memory = new MemoryBackend();
    const guard = await guardNode(memory, {
      heartbeatMs: 1_000,
      version: '9.9.9',
    });
    expect(await nodeKeys(memory)).toEqual([guard.key]);
    const record = decodeRecord((await memory.get(guard.key))!) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      id: guard.id,
      state: 'serving',
      pid: process.pid,
      version: '9.9.9',
      heartbeatMs: 1_000,
    });
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    await guard.release();
    await guard.release();
    expect(await nodeKeys(memory)).toEqual([]);
    // A released guard writes nothing, even right after its last heartbeat.
    expect((await rejection(guard.backend.put('repo/b', bytes))).message).toBe(
      'this server released its node record, so it does not write'
    );
    expect(await memory.get('repo/b')).toBeUndefined();
  });

  test('a second server on the same store is refused and leaves no record', async () => {
    const memory = new MemoryBackend();
    const first = await guardNode(memory, { heartbeatMs: 1_000 });
    try {
      const refused = await guardNode(memory, { heartbeatMs: 1_000 }).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(NodeRefusedError);
      const error = refused as NodeRefusedError;
      expect(error.peers.map((peer) => peer.id)).toEqual([first.id]);
      expect(error.message).toStartWith(
        `another thaddeus server is running on this store (node ${first.id.slice(0, 8)} on `
      );
      expect(error.message).toContain(
        "this server orders each repository's writes in its own process"
      );
      expect(await nodeKeys(memory)).toEqual([first.key]);
    } finally {
      await first.release();
    }
  });

  test('servers that order writes across nodes share a backend whose conditional writes are shared', async () => {
    const shared = claiming(new MemoryBackend(), 'shared');
    const a = await guardNode(shared, {
      heartbeatMs: 1_000,
      serverOrdering: 'shared',
    });
    const b = await guardNode(shared, {
      heartbeatMs: 1_000,
      serverOrdering: 'shared',
    });
    expect(await nodeKeys(shared)).toEqual([a.key, b.key].sort());
    await a.release();
    await b.release();
  });

  test('and are still refused on a backend whose conditional writes stay in one process', async () => {
    const memory = new MemoryBackend();
    const a = await guardNode(memory, {
      heartbeatMs: 1_000,
      serverOrdering: 'shared',
    });
    try {
      expect(
        (
          await rejection(
            guardNode(memory, { heartbeatMs: 1_000, serverOrdering: 'shared' })
          )
        ).message
      ).toContain('atomic only within one process');
    } finally {
      await a.release();
    }
  });

  test('a backend without conditional writes is refused before anything is written', async () => {
    const memory = new MemoryBackend();
    expect(
      (await rejection(guardNode(claiming(memory, 'none')))).message
    ).toContain('the node guard needs a backend with conditional writes');
    expect(await memory.list('')).toEqual([]);
  });

  test('a record nobody rewrites is retired after five of its heartbeats', async () => {
    const memory = new MemoryBackend();
    const stale = `${NODE_KEY_PREFIX}${'a'.repeat(32)}`;
    await memory.put(stale, foreignRecord('a'.repeat(32), 40));
    const log: string[] = [];
    const started = performance.now();
    const guard = await guardNode(memory, {
      heartbeatMs: 1_000,
      log: (line) => log.push(line),
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(195);
    expect(log).toEqual([
      "waiting 0.2 s to see whether this store's other server is still running (node aaaaaaaa on gone-host, pid 4242, serving since 2026-12-01T00:00:00.000Z)",
    ]);
    // The stale record is now a tombstone naming this server.
    expect(await nodeKeys(memory)).toEqual([guard.key, stale].sort());
    expect(await retiredBy(memory, stale)).toBe(guard.id);
    await guard.release();
    expect(await nodeKeys(memory)).toEqual([stale]);
    // The next server deletes the tombstone.
    const next = await guardNode(memory, { heartbeatMs: 1_000 });
    expect(await nodeKeys(memory)).toEqual([next.key]);
    await next.release();
  });

  test('a record that keeps changing belongs to a running server', async () => {
    const memory = new MemoryBackend();
    const peer = `${NODE_KEY_PREFIX}${'b'.repeat(32)}`;
    let beat = 0;
    await memory.put(peer, foreignRecord('b'.repeat(32), 40));
    const heartbeat = setInterval(() => {
      beat += 1;
      void memory.put(
        peer,
        foreignRecord('b'.repeat(32), 40, { startedAt: `beat ${beat}` })
      );
    }, 20);
    try {
      expect(
        await rejection(guardNode(memory, { heartbeatMs: 1_000 }))
      ).toBeInstanceOf(NodeRefusedError);
      expect(await nodeKeys(memory)).toEqual([peer]);
    } finally {
      clearInterval(heartbeat);
    }
  });

  test('a record from a stopped process on this kernel and pid namespace is retired without waiting', async () => {
    const self = { host: 'h', pid: 100, boot: 'boot', pidns: 'pid:[9]' };
    for (const [pid, alive, waits] of [
      [200, false, false],
      [100, true, false], // this process's own pid: an earlier run of it
      [200, true, true],
    ] as const) {
      const memory = new MemoryBackend();
      const stale = `${NODE_KEY_PREFIX}${'c'.repeat(32)}`;
      await memory.put(
        stale,
        foreignRecord('c'.repeat(32), 40, {
          boot: 'boot',
          pidns: 'pid:[9]',
          pid,
        })
      );
      const log: string[] = [];
      const guard = await guardNode(memory, {
        heartbeatMs: 1_000,
        self,
        isAlive: () => alive,
        log: (line) => log.push(line),
      });
      expect(log.length > 0).toBe(waits);
      expect(await retiredBy(memory, stale)).toBe(guard.id);
      await guard.release();
    }
  });

  test('a record from another pid namespace is watched even when its pid is free here', async () => {
    const memory = new MemoryBackend();
    await memory.put(
      `${NODE_KEY_PREFIX}${'d'.repeat(32)}`,
      foreignRecord('d'.repeat(32), 40, { boot: 'boot', pidns: 'pid:[2]' })
    );
    const log: string[] = [];
    const guard = await guardNode(memory, {
      heartbeatMs: 1_000,
      self: { host: 'h', pid: 1, boot: 'boot', pidns: 'pid:[1]' },
      isAlive: () => false,
      log: (line) => log.push(line),
    });
    expect(log).toHaveLength(1);
    await guard.release();
  });

  test('a tombstone left behind is deleted, and an unreadable record is watched', async () => {
    const memory = new MemoryBackend();
    const tombstone = `${NODE_KEY_PREFIX}${'e'.repeat(32)}`;
    const junk = `${NODE_KEY_PREFIX}junk`;
    await memory.put(
      tombstone,
      encodeRecord({
        kind: 'thaddeus-node',
        retiredBy: 'f'.repeat(32),
        host: 'h',
        pid: 1,
      })
    );
    await memory.put(junk, new TextEncoder().encode('not a record'));
    const log: string[] = [];
    const guard = await guardNode(memory, {
      heartbeatMs: 40,
      log: (line) => log.push(line),
    });
    expect(log).toEqual([
      `waiting 0.2 s to see whether this store's other server is still running (an unreadable node record at ${junk})`,
    ]);
    expect(await memory.get(tombstone)).toBeUndefined();
    expect(await retiredBy(memory, junk)).toBe(guard.id);
    await guard.release();
  });
});

describe('a server whose record another server retired', () => {
  // Starts a guard on a manual clock, so a test decides when heartbeats are
  // overdue. Its timer is set far beyond the test.
  async function guarded(backend: Full = new MemoryBackend()) {
    let clock = 0;
    const guard = await guardNode(backend, {
      heartbeatMs: 30_000,
      now: () => clock,
    });
    return {
      guard,
      backend,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  test('confirms its record before writing once two heartbeats have passed, and stops', async () => {
    const { guard, backend, advance } = await guarded();
    const seen = await backend.getVersioned(guard.key);
    await backend.putIf(
      guard.key,
      encodeRecord({
        kind: 'thaddeus-node',
        retiredBy: '1'.repeat(32),
        host: 'other-host',
        pid: 7,
      }),
      { version: seen!.version }
    );
    advance(60_001);
    const refused = await guard.backend
      .put('repo/late', bytes)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(BackendError);
    expect((refused as BackendError).code).toBe('unavailable');
    expect((refused as Error).message).toStartWith(
      'this server no longer holds its node record: another thaddeus server (node 11111111 on other-host, pid 7) found'
    );
    expect(await backend.get('repo/late')).toBeUndefined();
    expect(await guard.lost).toContain('took over the store');
    // Every later write is refused without asking the store again.
    expect(
      (await rejection(guard.backend.delete('repo/other'))).message
    ).toContain('no longer holds its node record');
    expect(
      await rejection(guard.backend.putIfAbsent!('repo/other', bytes))
    ).toBeInstanceOf(BackendError);
    // The tombstone belongs to the other server now.
    await guard.release();
    expect(await backend.get(guard.key)).toBeDefined();
  });

  test('writes within two heartbeats of the last one cost no extra store call', async () => {
    const memory = new MemoryBackend();
    let conditional = 0;
    const counting = claiming(memory, 'shared');
    const putIf = counting.putIf;
    counting.putIf = (key, value, expected) => {
      conditional += 1;
      return putIf(key, value, expected);
    };
    const { guard, advance } = await guarded(counting);
    const before = conditional;
    for (let i = 0; i < 10; i++) await guard.backend.put(`repo/${i}`, bytes);
    advance(60_000);
    await guard.backend.put('repo/edge', bytes);
    expect(conditional).toBe(before);
    advance(1);
    await guard.backend.put('repo/after', bytes);
    expect(conditional).toBe(before + 1);
    await guard.release();
  });

  test('refuses writes while the store cannot take its heartbeat, and resumes after', async () => {
    const memory = new MemoryBackend();
    let broken = false;
    const flaky = claiming(memory, 'shared');
    const putIf = flaky.putIf;
    flaky.putIf = (key, value, expected) => {
      if (broken && key.startsWith(NODE_KEY_PREFIX)) {
        return Promise.reject(new BackendError('unavailable', 'disk full'));
      }
      return putIf(key, value, expected);
    };
    const { guard, advance } = await guarded(flaky);
    broken = true;
    advance(60_001);
    expect(
      (await rejection(guard.backend.put('repo/a', bytes))).message
    ).toContain(
      'this server could not confirm its node record, so it does not write'
    );
    expect(await memory.get('repo/a')).toBeUndefined();
    broken = false;
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    await guard.release();
  });
});

describe('a heartbeat held up for more than four heartbeats', () => {
  // A backend whose conditional write to a node record, once `paused` is set,
  // lands whatever the key holds: a write that passed its check before a
  // pause and finished after, as FileBackend can between processes.
  function pausedMidWrite(memory: MemoryBackend, domain: 'shared' | 'process') {
    const state = { paused: false };
    const backend = claiming(memory, domain);
    const putIf = backend.putIf;
    backend.putIf = async (key, value, expected) => {
      if (
        state.paused &&
        key.startsWith(NODE_KEY_PREFIX) &&
        'version' in expected
      ) {
        await memory.put(key, value);
        const landed = await memory.getVersioned(key);
        return { status: 'written', version: landed!.version } as const;
      }
      return putIf(key, value, expected);
    };
    return { backend, state };
  }

  async function heldUp(
    withTaker: boolean,
    domain: 'shared' | 'process' = 'process'
  ) {
    const memory = new MemoryBackend();
    const { backend, state } = pausedMidWrite(memory, domain);
    let clock = 0;
    const guard = await guardNode(backend, {
      heartbeatMs: 30_000,
      now: () => clock,
    });
    // Another server retired the record and, in one case, is serving.
    const seen = await memory.getVersioned(guard.key);
    await memory.putIf(
      guard.key,
      encodeRecord({
        kind: 'thaddeus-node',
        retiredBy: '2'.repeat(32),
        host: 'taker',
        pid: 9,
      }),
      { version: seen!.version }
    );
    if (withTaker) {
      await memory.put(
        `${NODE_KEY_PREFIX}${'2'.repeat(32)}`,
        foreignRecord('2'.repeat(32), 2_000, { host: 'taker', pid: 9 })
      );
    }
    state.paused = true;
    clock += 120_001;
    return { guard, memory };
  }

  test('stops when another server has a record, even though the write landed', async () => {
    const { guard, memory } = await heldUp(true);
    expect(
      (await rejection(guard.backend.put('repo/a', bytes))).message
    ).toContain('no longer holds its node record');
    expect(await guard.lost).toStartWith(
      "this server's heartbeat took 120.0 s, long enough for another server to judge it stopped, and the store now holds node 22222222 on taker, pid 9"
    );
    expect(await memory.get('repo/a')).toBeUndefined();
    await guard.release();
  });

  test('carries on when no other server has a record', async () => {
    const { guard, memory } = await heldUp(false);
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    expect(await stillHeld(guard)).toBe(true);
    await guard.release();
  });

  test('trusts a landed heartbeat on a backend whose conditional writes are shared', async () => {
    // There a heartbeat cannot land on a tombstone, so it does not look.
    const { guard, memory } = await heldUp(true, 'shared');
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    expect(await stillHeld(guard)).toBe(true);
    await guard.release();
  });

  test('is not stopped by a record a process provably gone left behind', async () => {
    // A second server killed while it waited leaves a `starting` record.
    // A store outage longer than four heartbeats then makes the next
    // heartbeat look for other records.
    const memory = new MemoryBackend();
    let broken = false;
    const flaky = claiming(memory, 'process');
    const putIf = flaky.putIf;
    flaky.putIf = (key, value, expected) =>
      broken && key.startsWith(NODE_KEY_PREFIX)
        ? Promise.reject(new BackendError('unavailable', 'store down'))
        : putIf(key, value, expected);
    let clock = 0;
    const guard = await guardNode(flaky, {
      heartbeatMs: 30_000,
      now: () => clock,
      self: { host: 'h', pid: 100, boot: 'boot', pidns: 'pid:[9]' },
      isAlive: () => false,
    });
    await memory.put(
      `${NODE_KEY_PREFIX}${'3'.repeat(32)}`,
      foreignRecord('3'.repeat(32), 30_000, {
        boot: 'boot',
        pidns: 'pid:[9]',
        pid: 200,
      })
    );
    broken = true;
    clock += 120_001;
    await rejection(guard.backend.put('repo/a', bytes));
    broken = false;
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    expect(await stillHeld(guard)).toBe(true);
    await guard.release();
  });
});

describe('cleanup and aborts', () => {
  test('a create whose answer was lost deletes the record it may have written', async () => {
    const memory = new MemoryBackend();
    const lossy = claiming(memory, 'process');
    const putIf = lossy.putIf;
    lossy.putIf = async (key, value, expected) => {
      await putIf(key, value, expected);
      throw new Error('connection reset');
    };
    expect((await rejection(guardNode(lossy))).message).toBe(
      'connection reset'
    );
    expect(await nodeKeys(memory)).toEqual([]);
  });

  test('a failed delete on release can be retried', async () => {
    const memory = new MemoryBackend();
    const flaky = claiming(memory, 'process');
    let failDelete = false;
    flaky.delete = async (key) => {
      if (failDelete) {
        failDelete = false;
        throw new Error('store down');
      }
      await memory.delete(key);
    };
    const guard = await guardNode(flaky, { heartbeatMs: 1_000 });
    failDelete = true;
    expect((await rejection(guard.release())).message).toBe('store down');
    expect(await nodeKeys(memory)).toEqual([guard.key]);
    await guard.release();
    expect(await nodeKeys(memory)).toEqual([]);
  });

  test('an abort while the serving state is written ends the start', async () => {
    const memory = new MemoryBackend();
    const controller = new AbortController();
    const aborting = claiming(memory, 'process');
    const putIf = aborting.putIf;
    aborting.putIf = async (key, value, expected) => {
      // The write that marks the record serving.
      if ('version' in expected) controller.abort(new Error('stopping'));
      return putIf(key, value, expected);
    };
    const refused = await rejection(
      guardNode(aborting, { heartbeatMs: 1_000, signal: controller.signal })
    );
    expect(refused.message).toBe('stopping');
    expect(await nodeKeys(memory)).toEqual([]);
  });

  test('a record another starting server retires while this one watches is not counted', async () => {
    const memory = new MemoryBackend();
    const watched = `${NODE_KEY_PREFIX}${'4'.repeat(32)}`;
    await memory.put(watched, foreignRecord('4'.repeat(32), 40));
    // Another starting server retires it during the watch, then exits.
    const retire = setTimeout(() => {
      void memory.put(
        watched,
        encodeRecord({
          kind: 'thaddeus-node',
          retiredBy: '5'.repeat(32),
          host: 'h',
          pid: 1,
        })
      );
    }, 80);
    try {
      const guard = await guardNode(memory, { heartbeatMs: 1_000 });
      expect(await nodeKeys(memory)).toContain(guard.key);
      await guard.release();
    } finally {
      clearTimeout(retire);
    }
  });
});

describe('a heartbeat that landed although its call failed', () => {
  test('is not mistaken for another server taking the record', async () => {
    const memory = new MemoryBackend();
    let failAfterWriting = false;
    const lossy = claiming(memory, 'process');
    const putIf = lossy.putIf;
    // The write lands and its answer is lost, as an S3 PUT can.
    lossy.putIf = async (key, value, expected) => {
      const result = await putIf(key, value, expected);
      if (failAfterWriting && key.startsWith(NODE_KEY_PREFIX)) {
        failAfterWriting = false;
        throw new Error('connection reset');
      }
      return result;
    };
    let clock = 0;
    const guard = await guardNode(lossy, {
      heartbeatMs: 30_000,
      now: () => clock,
    });
    failAfterWriting = true;
    clock += 60_001;
    expect((await rejection(guard.backend.put('repo/a', bytes))).message).toBe(
      'this server could not confirm its node record, so it does not write'
    );
    // The next heartbeat finds its own record under a newer version.
    await guard.backend.put('repo/a', bytes);
    expect(await memory.get('repo/a')).toEqual(bytes);
    expect(await stillHeld(guard)).toBe(true);
    const record = decodeRecord((await memory.get(guard.key))!) as {
      beat: number;
    };
    expect(record.beat).toBe(3);
    await guard.release();
  });
});

describe('real processes over one directory', () => {
  const fixture = join(import.meta.dir, 'fixtures', 'node-guard-child.ts');
  // Long enough that a loaded runner does not trip the 2-heartbeat fence.
  const HEARTBEAT_MS = 200;

  interface Child {
    proc: Subprocess<'ignore', 'pipe', 'inherit'>;
    output(): string;
    waitFor(prefix: string): Promise<string>;
  }

  // Starts the fixture: one guarded server process over `dir`.
  function start(dir: string): Child {
    const proc = Bun.spawn(['bun', fixture, dir, String(HEARTBEAT_MS)], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    children.add(proc);
    void proc.exited.then(() => children.delete(proc));
    let text = '';
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        text += decoder.decode(chunk, { stream: true });
      }
    })();
    const waitFor = async (prefix: string): Promise<string> => {
      const deadline = performance.now() + 15_000;
      for (;;) {
        const line = text.split('\n').find((l) => l.startsWith(prefix));
        if (line !== undefined) return line;
        if (proc.exitCode !== null || performance.now() > deadline) {
          await Bun.sleep(50);
          const late = text.split('\n').find((l) => l.startsWith(prefix));
          if (late !== undefined) return late;
          throw new Error(`no "${prefix}" line; output: ${text}`);
        }
        await Bun.sleep(10);
      }
    };
    return { proc, output: () => text, waitFor };
  }

  test('a second process is refused while the first one serves', async () => {
    const dir = mkdtempSync(join(tmp, 'refused-'));
    const first = start(dir);
    const id = (await first.waitFor('serving ')).slice('serving '.length);
    const second = start(dir);
    expect(await second.proc.exited).toBe(3);
    expect(await second.waitFor('refused ')).toStartWith(
      `refused another thaddeus server is running on this store (node ${id.slice(0, 8)} on `
    );
    expect(first.proc.exitCode).toBeNull();
    expect(await nodeKeys(new FileBackend(dir))).toEqual([
      `${NODE_KEY_PREFIX}${id}`,
    ]);
    first.proc.kill('SIGKILL');
    await first.proc.exited;
  }, 30_000);

  test.skipIf(!linuxFacts)(
    'a process killed on this kernel is replaced without waiting',
    async () => {
      const dir = mkdtempSync(join(tmp, 'killed-'));
      const first = start(dir);
      const id = (await first.waitFor('serving ')).slice('serving '.length);
      first.proc.kill('SIGKILL');
      await first.proc.exited;
      const log: string[] = [];
      const started = performance.now();
      const guard = await guardNode(new FileBackend(dir), {
        heartbeatMs: HEARTBEAT_MS,
        log: (line) => log.push(line),
      });
      const elapsed = performance.now() - started;
      expect(log).toEqual([]);
      expect(elapsed).toBeLessThan(5 * HEARTBEAT_MS);
      expect(
        await retiredBy(new FileBackend(dir), `${NODE_KEY_PREFIX}${id}`)
      ).toBe(guard.id);
      await guard.release();
    },
    30_000
  );

  test('a paused process is taken over, and writes nothing more once it resumes', async () => {
    const dir = mkdtempSync(join(tmp, 'paused-'));
    const store = new FileBackend(dir);
    const first = start(dir);
    const id = (await first.waitFor('serving ')).slice('serving '.length);
    await Bun.sleep(200);
    first.proc.kill('SIGSTOP');
    // Give the signal time to land before counting.
    await Bun.sleep(50);
    const before = (await store.list(`probe/${id}/`)).length;
    expect(before).toBeGreaterThan(0);

    const log: string[] = [];
    const guard = await guardNode(store, {
      heartbeatMs: HEARTBEAT_MS,
      log: (line) => log.push(line),
    });
    expect(log).toHaveLength(1);
    expect(log[0]).toStartWith(
      `waiting 1.0 s to see whether this store's other server is still running (node ${id.slice(0, 8)} on `
    );

    first.proc.kill('SIGCONT');
    const code = await first.proc.exited;
    // It stops either at its next heartbeat (4) or at its next write (5).
    expect([4, 5]).toContain(code);
    // Usually its heartbeat meets the tombstone. When the pause caught that
    // heartbeat between its check and its rename, the write lands on the
    // tombstone instead, and the late heartbeat finds the new server's record.
    expect(first.output()).toContain(`node ${guard.id.slice(0, 8)} on `);
    expect(first.output()).toMatch(
      /judged it stopped and took over the store|long enough for another server to judge it stopped/
    );
    // At most the one write already past its check when the pause landed.
    const after = (await store.list(`probe/${id}/`)).length;
    expect(after - before).toBeLessThanOrEqual(1);
    // The new server keeps the store.
    expect(await nodeKeys(store)).toContain(guard.key);
    expect(
      await Promise.race([guard.lost, Bun.sleep(300).then(() => 'not lost')])
    ).toBe('not lost');
    await guard.release();
  }, 30_000);

  test('two processes started together never both serve', async () => {
    for (let round = 0; round < 3; round++) {
      const dir = mkdtempSync(join(tmp, 'race-'));
      const a = start(dir);
      const b = start(dir);
      // Each one either serves or exits refused within its watch window.
      const settle = async (child: Child) =>
        Promise.race([
          child.waitFor('serving ').then(
            () => 'serving',
            () => 'no serving line'
          ),
          child.proc.exited.then((code) => `exited ${code}`),
        ]);
      const outcomes = await Promise.all([settle(a), settle(b)]);
      // A refused one exits 3; give a serving one time to be displaced.
      await Bun.sleep(10 * HEARTBEAT_MS);
      // Count every child that ever announced serving, not only survivors.
      const announced = [a, b].filter((child) =>
        child
          .output()
          .split('\n')
          .some((line) => line.startsWith('serving '))
      );
      expect(announced.length).toBeLessThanOrEqual(1);
      const serving = [a, b].filter((child) => child.proc.exitCode === null);
      expect(serving.length).toBeLessThanOrEqual(1);
      // 3 is a refusal; 1 is losing the store while starting.
      for (const outcome of outcomes) {
        expect(['serving', 'exited 3', 'exited 1']).toContain(outcome);
      }
      for (const child of [a, b]) {
        child.proc.kill('SIGKILL');
        await child.proc.exited;
      }
    }
  }, 60_000);
});
