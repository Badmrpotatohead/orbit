import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluateTrackedWorkingTreeConflictStateOffThread } from '../src/queue-conflict-state-worker-client.js';
import { spawnGit } from './helpers/git.mjs';

test('PROMPT #5917 evaluates tracked marker scans in a worker and preserves conflict verdicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-queue-conflict-worker-'));
  try {
    for (const args of [['init'], ['config', 'user.email', 'orbit-test@example.invalid'], ['config', 'user.name', 'Orbit Test']]) {
      const result = spawnGit(root, args);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
    await writeFile(join(root, 'tracked.txt'), 'clean\n');
    let result = spawnGit(root, ['add', 'tracked.txt']);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const clean = await evaluateTrackedWorkingTreeConflictStateOffThread(root, { timeoutMs: 30_000 });
    assert.equal(clean.ok, true);
    assert.equal(clean.hasConflict, false);

    await writeFile(join(root, 'tracked.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n');
    const conflict = await evaluateTrackedWorkingTreeConflictStateOffThread(root, { timeoutMs: 30_000 });
    assert.equal(conflict.ok, true);
    assert.equal(conflict.hasConflict, true);
    assert.equal(conflict.reason, 'conflict_markers');
    assert.deepEqual(conflict.markerFiles.map(file => file.path), ['tracked.txt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
