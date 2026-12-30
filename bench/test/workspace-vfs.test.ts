import { FileBackend } from '@thaddeus.run/persist';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { measureWorkspacesVfs } from '../src/workspaces/vfs';

test('THA-114: VFS measurement counts zero new content objects on checkout, one per distinct edit, journal depths, and concurrent tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-vfs-bench-test-'));
  const originDir = join(dir, 'origin');
  const matDir = join(dir, 'mat');
  try {
    const result = await measureWorkspacesVfs({
      files: 20,
      size: 128,
      repeats: 2,
      coldRepeats: 1,
      origin: new FileBackend(originDir),
      originDir,
      originName: 'FileBackend',
      workspaceCounts: [1, 2],
      journalDepths: [0, 2],
      materializeCount: 4,
      materializeDir: matDir,
      log: () => undefined,
    });

    expect(result.mode).toBe('vfs');
    expect(result.scaling.baseline.contentObjects).toBe(21);
    expect(result.scaling.baseline.allocatedDiskBytes).toBeGreaterThan(0);

    // Opening 1 and 2 copy-on-write workcopies creates zero new sealed content objects.
    for (const row of result.scaling.afterCheckout) {
      expect(row.deltaFromBaseline.contentObjects).toBe(0);
      expect(row.deltaFromBaseline.factsObjects).toBe(0);
      expect(row.deltaFromBaseline.workspaceMetadataObjects).toBeGreaterThan(0);
    }

    // One distinct file edit per workspace adds exactly 1 sealed content object per workspace.
    for (const row of result.scaling.afterDistinctEdit) {
      expect(row.deltaFromCheckout?.contentObjects).toBe(row.workspaces);
      expect(row.deltaFromCheckout?.factsObjects).toBe(row.workspaces);
    }

    // Separate cold and warm call timings exist.
    expect(result.calls.some((c) => c.state === 'cold')).toBe(true);
    expect(result.calls.some((c) => c.state === 'warm')).toBe(true);
    expect(
      result.calls.some((c) => c.name.includes('setup') && c.state === 'warm')
    ).toBe(true);
    expect(
      result.calls.some((c) => c.name.includes('cleanup') && c.state === 'warm')
    ).toBe(true);

    // Journal depth save timings report each requested depth and rising backend reads.
    expect(result.journalDepths.map((d) => d.depth)).toEqual([0, 2]);
    expect(result.journalDepths[1].origin.gets).toBeGreaterThan(
      result.journalDepths[0].origin.gets
    );

    // Concurrent tool runs stay isolated and clean up completely.
    expect(result.concurrentTools.workers).toBe(4);
    expect(result.concurrentTools.isolated).toBe(true);
    expect(result.concurrentTools.cleanedUp).toBe(true);
    expect(result.materialization.files).toBe(4);
    expect(result.materialization.logicalBytes).toBe(4 * 128);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
