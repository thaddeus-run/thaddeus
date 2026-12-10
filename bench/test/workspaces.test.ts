import { MemoryBackend } from '@thaddeus.run/persist';
import { describe, expect, test } from 'bun:test';

import { run } from '../src/cli';
import { defaultHost } from '../src/record';
import {
  measureWorkspaces,
  patchedFile,
  patchEdit,
} from '../src/workspaces/measure';

// `bench workspaces` on a small repository over a MemoryBackend: every call
// is measured, and the counts that do not depend on the machine hold.
describe('bench workspaces', () => {
  test('measures every call warm and cold, and counts what each moved', async () => {
    const result = await measureWorkspaces({
      files: 30,
      size: 256,
      repeats: 3,
      coldRepeats: 2,
      origin: new MemoryBackend(),
      originName: 'MemoryBackend',
      log: () => {},
    });
    expect(result.files).toBe(30);
    expect(result.calls.map((c) => `${c.name} (${c.state})`)).toEqual([
      'create (cold)',
      'read 1 base file (cold)',
      'write 1 file (cold)',
      'create (warm)',
      'get (warm)',
      'read 1 base file (warm)',
      'write 1 file (warm)',
      'write 3 files (warm)',
      'read 1 changed file (warm)',
      'patch 1 line (warm)',
      'files page of 100 (warm)',
      'changes (warm)',
      'query 100 files (warm)',
    ]);
    const call = (name: string, state: 'warm' | 'cold') => {
      const found = result.calls.find(
        (c) => c.name === name && c.state === state
      );
      if (found === undefined) throw new Error(`no ${name} (${state})`);
      return found;
    };
    // Opening a workspace writes its record and two index entries.
    expect(call('create', 'warm').origin.puts).toBe(3);
    expect(call('create', 'cold').origin.puts).toBe(3);
    // One file written: its facts, its content, the audit record of the
    // seal and the journal entry. Three files: three of each, one entry.
    expect(call('write 1 file', 'warm').origin.puts).toBe(4);
    expect(call('write 3 files', 'warm').origin.puts).toBe(10);
    // A read stores only the audit record of the plaintext access.
    expect(call('read 1 base file', 'warm').origin.puts).toBe(1);
    expect(call('get', 'warm').origin.puts).toBe(0);
    // A patch sends the edit and not the file.
    expect(call('patch 1 line', 'warm').wire.requestBytes).toBeLessThan(600);
    // A cold read loads the base revision; a warm one does not.
    expect(call('read 1 base file', 'cold').origin.getBytes).toBeGreaterThan(
      call('read 1 base file', 'warm').origin.getBytes +
        result.revisionBytes / 2
    );
    for (const c of result.calls) expect(c.ms.p50).toBeGreaterThan(0);
  }, 120_000);

  test('a file size the patch calls cannot run on is refused before anything is published', async () => {
    const lines: string[] = [];
    const host = {
      ...defaultHost(),
      machineId: undefined,
      log: (line: string) => lines.push(line),
    };
    const started = Date.now();
    // A file too small to hold the line a patch edits.
    expect(await run(['workspaces', '--size', '1'], host)).toBe(2);
    expect(lines.join('\n')).toContain('a file takes at least 64 bytes');
    expect(lines.join('\n')).not.toContain('publishing');
    expect(Date.now() - started).toBeLessThan(5000);
    // The measurement refuses it too when it is called without the command.
    const direct = measureWorkspaces({
      files: 30,
      size: 1,
      repeats: 3,
      coldRepeats: 1,
      origin: new MemoryBackend(),
      originName: 'MemoryBackend',
      log: () => {},
    });
    expect(
      await direct.then(
        () => null,
        (e: Error) => e.message
      )
    ).toContain('a file takes at least 64 bytes');
  });

  test('a run that comes back to a file it patched goes on from what that patch wrote', async () => {
    // Of 22 files the third patch edits the file the first one did, and
    // the fifth edits it again.
    expect([0, 2, 4].map((i) => patchedFile(i, 22))).toEqual([3, 3, 3]);
    expect(patchEdit(3, 0)).toEqual({ find: '= 3;', replace: '= 3 + 1;' });
    expect(patchEdit(3, 2)).toEqual({
      find: '= 3 + 1 + 1;',
      replace: '= 3 + 1 + 1 + 1;',
    });
    const result = await measureWorkspaces({
      files: 22,
      size: 256,
      repeats: 6,
      coldRepeats: 1,
      origin: new MemoryBackend(),
      originName: 'MemoryBackend',
      log: () => {},
    });
    const patch = result.calls.find((c) => c.name === 'patch 1 line');
    expect(patch?.ms.p50).toBeGreaterThan(0);
  }, 120_000);
});
