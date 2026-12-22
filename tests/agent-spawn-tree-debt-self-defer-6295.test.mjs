import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { IoGovernor } from '../src/io-governor.js';
import { captureTreeSnapshot } from '../src/tree-debt-observation.js';

test('#6295 tree-debt snapshots cannot deadlock behind their spawn-owned Git lane', async () => {
  const owner = 'agent-spawn:orbit:queue-runner:10464';
  let releaseLane;
  let markLaneStarted;
  const laneRelease = new Promise(resolve => { releaseLane = resolve; });
  const laneStarted = new Promise(resolve => { markLaneStarted = resolve; });
  const governor = new IoGovernor({
    getHealthSnapshot: () => ({
      status: 'ok',
      currentHeavyOp: { label: owner },
      openHeavyOpLabels: [owner],
    }),
  });
  const occupiedLane = governor.run('launch-worktree-isolation', async () => {
    markLaneStarted();
    await laneRelease;
    return { ok: true };
  });
  await laneStarted;

  const descriptors = [];
  const governedGitJob = descriptor => {
    descriptors.push(descriptor);
    return governor.run(descriptor.label, async () => ({
      status: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }), {
      priority: descriptor.priority,
      allowDuringHeavyOp: descriptor.allowDuringHeavyOp,
    });
  };

  try {
    const snapshots = await Promise.race([
      Promise.all(Array.from({ length: 50 }, () => captureTreeSnapshot('C:/repo', {
        allowDuringHeavyOp: owner,
        runGitJob: governedGitJob,
      }))),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('spawn-owned tree snapshots remained parked behind the occupied Git lane')),
        1_000,
      )),
    ]);
    assert.equal(snapshots.length, 50);
    assert.ok(snapshots.every(snapshot => snapshot.treeDebtStatus === 'captured'));
  } finally {
    releaseLane();
    await occupiedLane;
  }

  assert.equal(descriptors.length, 50);
  assert.ok(descriptors.every(descriptor => descriptor.allowDuringHeavyOp === owner));
});

test('#6295 queued launch passes its exact heavy-operation owner to the tree snapshot', () => {
  const spawn = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  assert.match(
    spawn,
    /captureTreeSnapshot\(_executionRoot,\s*\{\s*allowDuringHeavyOp:\s*claim\.heavyOpLabel\s*\}\)/,
  );
});
