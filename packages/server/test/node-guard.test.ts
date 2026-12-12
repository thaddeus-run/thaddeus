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
import { enc, expectRejects } from './helpers';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-node-guard-'));
const children = new Set<Subprocess>();
afterAll(() => {
  for (const child of children) {
    child.kill('SIGCONT');
    child.kill('SIGKILL');
  }
  rmSync(tmp, { recursive: true, force: true });
});

const bytes = enc('value');
const linuxFacts =
  existsSync('/proc/sys/kernel/random/boot_id') &&
  existsSync('/proc/self/ns/pid');
type Full = Backend & ReplayNonceBackend & ConditionalBackend;

function claiming(
  memory: MemoryBackend,
  domain: 'shared' | 'process' | 'none'
): Full {
  const plain = {
    get: (k: string) => memory.get(k),
    put: (k: string, v: Uint8Array) => memory.put(k, v),
    delete: (k: string) => memory.delete(k),
    list: (p: string) => memory.list(p),
    openScan: (p: string) => memory.openScan(p),
    consumeNonce: memory.consumeNonce.bind(memory),
  };
  if (domain === 'none') return plain as unknown as Full;
  return {
    ...plain,
    conditionalWrites: domain,
    getVersioned: (k) => memory.getVersioned(k),
    putIf: (k, v, e) => memory.putIf(k, v, e),
    putIfAbsent: (k, v) => memory.putIfAbsent(k, v),
  };
}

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

const nodeKeys = async (backend: Backend) =>
  [...(await backend.list(NODE_KEY_PREFIX))].sort();

const retiredBy = async (backend: Backend, key: string) => {
  const raw = await backend.get(key);
  return raw === undefined
    ? undefined
    : (decodeRecord(raw) as { retiredBy?: string }).retiredBy;
};

const stillHeld = async (guard: { lost: Promise<string> }) =>
  (await Promise.race([guard.lost, Bun.sleep(20).then(() => 'held')])) ===
  'held';

describe('node guard', () => {
  test('topologyVerdict and backend conditional-write requirements gate multi-node access', async () => {
    const memory = new MemoryBackend();
    for (const b of [memory, claiming(memory, 'shared')]) {
      const v = topologyVerdict('process', b);
      expect(v.multiNode).toBe(false);
      expect(v.multiNode ? '' : v.reason).toContain(
        "orders each repository's writes in its own process"
      );
    }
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

    expect(
      (await expectRejects(guardNode(claiming(memory, 'none')))).message
    ).toContain('the node guard needs a backend with conditional writes');
    expect(await memory.list('')).toEqual([]);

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

    const proc = new MemoryBackend();
    const first = await guardNode(proc, {
      heartbeatMs: 1_000,
      serverOrdering: 'shared',
    });
    try {
      expect(
        (
          await expectRejects(
            guardNode(proc, { heartbeatMs: 1_000, serverOrdering: 'shared' })
          )
        ).message
      ).toContain('atomic only within one process');
    } finally {
      await first.release();
    }
  });

  test('lone server writes its record, serves, releases idempotently, and fences post-release writes', async () => {
    const memory = new MemoryBackend();
    const guard = await guardNode(memory, {
      heartbeatMs: 1_000,
      version: '9.9.9',
    });
    expect(await nodeKeys(memory)).toEqual([guard.key]);
    expect(decodeRecord((await memory.get(guard.key))!)).toMatchObject({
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
    expect(
      (await expectRejects(guard.backend.put('repo/b', bytes))).message
    ).toBe('this server released its node record, so it does not write');
    expect(await memory.get('repo/b')).toBeUndefined();
  });

  test('refuses a second live server — both in-process and actively heartbeating foreign peer', async () => {
    const m1 = new MemoryBackend();
    const first = await guardNode(m1, { heartbeatMs: 1_000 });
    try {
      const err = (await expectRejects(
        guardNode(m1, { heartbeatMs: 1_000 }),
        NodeRefusedError
      )) as NodeRefusedError;
      expect(err.peers.map((p) => p.id)).toEqual([first.id]);
      expect(err.message).toStartWith(
        `another thaddeus server is running on this store (node ${first.id.slice(0, 8)} on `
      );
      expect(await nodeKeys(m1)).toEqual([first.key]);
    } finally {
      await first.release();
    }

    const m2 = new MemoryBackend();
    const peer = `${NODE_KEY_PREFIX}${'b'.repeat(32)}`;
    let beat = 0;
    await m2.put(peer, foreignRecord('b'.repeat(32), 40));
    const timer = setInterval(() => {
      beat += 1;
      void m2.put(
        peer,
        foreignRecord('b'.repeat(32), 40, { startedAt: `beat ${beat}` })
      );
    }, 20);
    try {
      await expectRejects(
        guardNode(m2, { heartbeatMs: 1_000 }),
        NodeRefusedError
      );
      expect(await nodeKeys(m2)).toEqual([peer]);
    } finally {
      clearInterval(timer);
    }
  });

  test('retires stale and unreadable records after 5 heartbeats and deletes old tombstones', async () => {
    const memory = new MemoryBackend();
    const stale = `${NODE_KEY_PREFIX}${'a'.repeat(32)}`;
    const tombstone = `${NODE_KEY_PREFIX}${'e'.repeat(32)}`;
    const junk = `${NODE_KEY_PREFIX}junk`;
    await memory.put(stale, foreignRecord('a'.repeat(32), 40));
    await memory.put(
      tombstone,
      encodeRecord({
        kind: 'thaddeus-node',
        retiredBy: 'f'.repeat(32),
        host: 'h',
        pid: 1,
      })
    );
    await memory.put(junk, enc('not a record'));

    const log: string[] = [];
    const started = performance.now();
    const guard = await guardNode(memory, {
      heartbeatMs: 40,
      log: (line) => log.push(line),
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(195);
    expect(log).toHaveLength(1);
    expect(await memory.get(tombstone)).toBeUndefined();
    expect(await retiredBy(memory, stale)).toBe(guard.id);
    expect(await retiredBy(memory, junk)).toBe(guard.id);
    await guard.release();

    const next = await guardNode(memory, { heartbeatMs: 1_000 });
    expect(await nodeKeys(memory)).toEqual([next.key]);
    await next.release();
  });

  test('same-kernel dead/self PIDs retire without waiting; live PID or other pidns waits', async () => {
    const self = { host: 'h', pid: 100, boot: 'boot', pidns: 'pid:[9]' };
    for (const [pid, pidns, alive, waits] of [
      [200, 'pid:[9]', false, false],
      [100, 'pid:[9]', true, false],
      [200, 'pid:[9]', true, true],
      [200, 'pid:[2]', false, true],
    ] as const) {
      const memory = new MemoryBackend();
      const stale = `${NODE_KEY_PREFIX}${'c'.repeat(32)}`;
      await memory.put(
        stale,
        foreignRecord('c'.repeat(32), 40, { boot: 'boot', pidns, pid })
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

  test('heartbeat renewal fences after 2 beats, survives outages/lost responses, and halts when retired', async () => {
    const memory = new MemoryBackend();
    let conditional = 0;
    let mode: 'ok' | 'reject' | 'failAfter' = 'ok';
    const backend = claiming(memory, 'shared');
    const rawPutIf = backend.putIf;
    backend.putIf = async (key, value, expected) => {
      conditional += 1;
      if (mode === 'reject' && key.startsWith(NODE_KEY_PREFIX)) {
        throw new BackendError('unavailable', 'disk full');
      }
      const res = await rawPutIf(key, value, expected);
      if (mode === 'failAfter' && key.startsWith(NODE_KEY_PREFIX)) {
        mode = 'ok';
        throw new Error('connection reset');
      }
      return res;
    };

    let clock = 0;
    const guard = await guardNode(backend, {
      heartbeatMs: 30_000,
      now: () => clock,
    });
    const before = conditional;
    for (let i = 0; i < 5; i++) await guard.backend.put(`repo/${i}`, bytes);
    clock += 60_000;
    await guard.backend.put('repo/edge', bytes);
    expect(conditional).toBe(before);

    clock += 1;
    await guard.backend.put('repo/renewed', bytes);
    expect(conditional).toBe(before + 1);

    mode = 'reject';
    clock += 60_001;
    expect(
      (await expectRejects(guard.backend.put('repo/outage', bytes))).message
    ).toContain('could not confirm its node record');
    expect(await memory.get('repo/outage')).toBeUndefined();
    mode = 'ok';
    await guard.backend.put('repo/outage', bytes);
    expect(await memory.get('repo/outage')).toEqual(bytes);

    mode = 'failAfter';
    clock += 60_001;
    await expectRejects(guard.backend.put('repo/ambig', bytes));
    await guard.backend.put('repo/ambig', bytes);
    expect(await memory.get('repo/ambig')).toEqual(bytes);
    expect(await stillHeld(guard)).toBe(true);

    const seen = await memory.getVersioned(guard.key);
    await memory.putIf(
      guard.key,
      encodeRecord({
        kind: 'thaddeus-node',
        retiredBy: '1'.repeat(32),
        host: 'other-host',
        pid: 7,
      }),
      { version: seen!.version }
    );
    clock += 60_001;
    const refused = (await expectRejects(
      guard.backend.put('repo/late', bytes),
      BackendError
    )) as BackendError;
    expect(refused.code).toBe('unavailable');
    expect(refused.message).toStartWith(
      'this server no longer holds its node record: another thaddeus server (node 11111111 on other-host, pid 7) found'
    );
    expect(await memory.get('repo/late')).toBeUndefined();
    expect(await guard.lost).toContain('took over the store');
    expect(
      (await expectRejects(guard.backend.delete('repo/other'))).message
    ).toContain('no longer holds its node record');
    await expectRejects(
      guard.backend.putIfAbsent!('repo/other', bytes),
      BackendError
    );
    await guard.release();
    expect(await memory.get(guard.key)).toBeDefined();
  });

  test('overdue heartbeat > 4 beats checks peers on process backends and trusts CAS on shared backends', async () => {
    async function runOverdue(
      peerKind: 'live' | 'none' | 'dead',
      domain: 'process' | 'shared'
    ) {
      const memory = new MemoryBackend();
      let paused = false;
      const backend = claiming(memory, domain);
      const rawPutIf = backend.putIf;
      backend.putIf = async (key, value, expected) => {
        if (
          paused &&
          key.startsWith(NODE_KEY_PREFIX) &&
          'version' in expected
        ) {
          await memory.put(key, value);
          return {
            status: 'written',
            version: (await memory.getVersioned(key))!.version,
          } as const;
        }
        return rawPutIf(key, value, expected);
      };
      let clock = 0;
      const guard = await guardNode(backend, {
        heartbeatMs: 30_000,
        now: () => clock,
        self: { host: 'h', pid: 100, boot: 'boot', pidns: 'pid:[9]' },
        isAlive: () => false,
      });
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
      if (peerKind !== 'none') {
        await memory.put(
          `${NODE_KEY_PREFIX}${'2'.repeat(32)}`,
          foreignRecord(
            '2'.repeat(32),
            2_000,
            peerKind === 'dead'
              ? { boot: 'boot', pidns: 'pid:[9]', pid: 200 }
              : { host: 'taker', pid: 9 }
          )
        );
      }
      paused = true;
      clock += 120_001;
      return { guard, memory };
    }

    const stopped = await runOverdue('live', 'process');
    expect(
      (await expectRejects(stopped.guard.backend.put('repo/a', bytes))).message
    ).toContain('no longer holds its node record');
    expect(await stopped.guard.lost).toStartWith(
      "this server's heartbeat took 120.0 s"
    );
    expect(await stopped.memory.get('repo/a')).toBeUndefined();
    await stopped.guard.release();

    for (const [peerKind, domain] of [
      ['none', 'process'],
      ['dead', 'process'],
      ['live', 'shared'],
    ] as const) {
      const ok = await runOverdue(peerKind, domain);
      await ok.guard.backend.put('repo/a', bytes);
      expect(await ok.memory.get('repo/a')).toEqual(bytes);
      expect(await stillHeld(ok.guard)).toBe(true);
      await ok.guard.release();
    }
  });

  test('cleans up lost creates, aborts mid-start, retries failed release delete, and ignores concurrently retired peers', async () => {
    const m1 = new MemoryBackend();
    const lossy = claiming(m1, 'process');
    const rawPutIf = lossy.putIf;
    lossy.putIf = async (k, v, e) => {
      await rawPutIf(k, v, e);
      throw new Error('connection reset');
    };
    expect((await expectRejects(guardNode(lossy))).message).toBe(
      'connection reset'
    );
    expect(await nodeKeys(m1)).toEqual([]);

    const m2 = new MemoryBackend();
    const flaky = claiming(m2, 'process');
    let failDelete = false;
    flaky.delete = async (k) => {
      if (failDelete) {
        failDelete = false;
        throw new Error('store down');
      }
      await m2.delete(k);
    };
    const g2 = await guardNode(flaky, { heartbeatMs: 1_000 });
    failDelete = true;
    expect((await expectRejects(g2.release())).message).toBe('store down');
    expect(await nodeKeys(m2)).toEqual([g2.key]);
    await g2.release();
    expect(await nodeKeys(m2)).toEqual([]);

    const m3 = new MemoryBackend();
    const controller = new AbortController();
    const aborting = claiming(m3, 'process');
    const putIf3 = aborting.putIf;
    aborting.putIf = async (k, v, e) => {
      if ('version' in e) controller.abort(new Error('stopping'));
      return putIf3(k, v, e);
    };
    expect(
      (
        await expectRejects(
          guardNode(aborting, { heartbeatMs: 1_000, signal: controller.signal })
        )
      ).message
    ).toBe('stopping');
    expect(await nodeKeys(m3)).toEqual([]);

    const m4 = new MemoryBackend();
    const watched = `${NODE_KEY_PREFIX}${'4'.repeat(32)}`;
    await m4.put(watched, foreignRecord('4'.repeat(32), 40));
    const retire = setTimeout(() => {
      void m4.put(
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
      const g4 = await guardNode(m4, { heartbeatMs: 1_000 });
      expect(await nodeKeys(m4)).toContain(g4.key);
      await g4.release();
    } finally {
      clearTimeout(retire);
    }
  });

  const fixture = join(import.meta.dir, 'fixtures', 'node-guard-child.ts');
  const HEARTBEAT_MS = 150;

  interface Child {
    proc: Subprocess<'ignore', 'pipe', 'inherit'>;
    output(): string;
    waitFor(prefix: string): Promise<string>;
  }

  function startChild(dir: string): Child {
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

  test('real processes refuse a second live node, replace SIGKILL fast on Linux, and never dual-serve on startup race', async () => {
    const dir = mkdtempSync(join(tmp, 'live-'));
    const first = startChild(dir);
    const id = (await first.waitFor('serving ')).slice('serving '.length);
    const second = startChild(dir);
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
    const log: string[] = [];
    const started = performance.now();
    const guard = await guardNode(new FileBackend(dir), {
      heartbeatMs: HEARTBEAT_MS,
      log: (line) => log.push(line),
    });
    if (linuxFacts) {
      expect(log).toEqual([]);
      expect(performance.now() - started).toBeLessThan(5 * HEARTBEAT_MS);
    }
    expect(
      await retiredBy(new FileBackend(dir), `${NODE_KEY_PREFIX}${id}`)
    ).toBe(guard.id);
    await guard.release();

    const raceDir = mkdtempSync(join(tmp, 'race-'));
    const a = startChild(raceDir);
    const b = startChild(raceDir);
    const settle = (child: Child) =>
      Promise.race([
        child.waitFor('serving ').then(
          () => 'serving',
          () => 'no serving line'
        ),
        child.proc.exited.then((code) => `exited ${code}`),
      ]);
    const outcomes = await Promise.all([settle(a), settle(b)]);
    await Bun.sleep(8 * HEARTBEAT_MS);
    const announced = [a, b].filter((c) =>
      c
        .output()
        .split('\n')
        .some((l) => l.startsWith('serving '))
    );
    expect(announced.length).toBeLessThanOrEqual(1);
    for (const o of outcomes) {
      expect(['serving', 'exited 3', 'exited 1']).toContain(o);
    }
    for (const c of [a, b]) {
      c.proc.kill('SIGKILL');
      await c.proc.exited;
    }
  }, 30_000);

  test('real paused process (SIGSTOP) is taken over and fenced on SIGCONT', async () => {
    const dir = mkdtempSync(join(tmp, 'paused-'));
    const store = new FileBackend(dir);
    const first = startChild(dir);
    const id = (await first.waitFor('serving ')).slice('serving '.length);
    await Bun.sleep(150);
    first.proc.kill('SIGSTOP');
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
      `waiting ${((5 * HEARTBEAT_MS) / 1_000).toFixed(1)} s to see whether this store's other server is still running (node ${id.slice(0, 8)} on `
    );

    first.proc.kill('SIGCONT');
    expect([4, 5]).toContain(await first.proc.exited);
    expect(first.output()).toContain(`node ${guard.id.slice(0, 8)} on `);
    expect(first.output()).toMatch(
      /judged it stopped and took over the store|long enough for another server to judge it stopped/
    );
    expect(
      (await store.list(`probe/${id}/`)).length - before
    ).toBeLessThanOrEqual(1);
    expect(await nodeKeys(store)).toContain(guard.key);
    expect(
      await Promise.race([guard.lost, Bun.sleep(250).then(() => 'not lost')])
    ).toBe('not lost');
    await guard.release();
  }, 30_000);
});
