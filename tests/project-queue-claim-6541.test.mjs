import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createProjectQueueScheduler } from '../src/project-queue-scheduler.js';

test('#6541 independent scheduler instances retain SQLite exactly-once claim authority', {
  skip: !process.versions.electron,
}, async () => {
  const scratchRoot = resolve('.orbit', 'tmp');
  const testRoot = join(scratchRoot, `project-queue-claim-6541-${randomUUID()}`);
  const configDir = join(testRoot, 'config');
  const projectRoot = join(testRoot, 'project');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    settings: { nodeName: 'scheduler-test' },
    projects: {
      orbit: {
        path: projectRoot,
        completion_log: 'COMPLETION_LOG.md',
        settings: { dispatchWithoutHumanApproval: false },
      },
    },
  }, null, 2));

  const priorConfigDir = process.env.ORBIT_CONFIG_DIR;
  const priorApprovalStamp = process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
  process.env.ORBIT_CONFIG_DIR = configDir;
  process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
  let queue = null;
  try {
    queue = await import('../src/queue.js');
    await queue.initQueue();
    const rowId = queue.enqueue(
      'orbit',
      '[Orbit] Prompt #6541 — exactly once claim\ncomplexity: high\n\nTest claim fencing.',
      null,
      'pending_approval',
    );
    assert.equal(queue.approvePrompt(rowId, {
      actor: 'operator',
      surface: 'test',
      nodeIdentity: 'scheduler-test',
    }).ok, true);

    const successfulClaims = [];
    const runProjectTick = async (_project, { launch }) => {
      const claim = queue.claimPromptForRunner(rowId, {
        source: `scheduler-${successfulClaims.length + 1}`,
        maxParallel: 2,
        maxGlobalParallel: 2,
      });
      if (!claim.ok) return { claimed: false, reason: claim.reason };
      successfulClaims.push(claim.row.launch_attempt_id);
      return launch(rowId, async () => ({ launched: true }));
    };
    const options = {
      getProjects: () => ['orbit'],
      runProjectTick,
      readAuthoritativeCounts: () => ({}),
      intervalMs: 60_000,
    };
    const first = createProjectQueueScheduler(options);
    const second = createProjectQueueScheduler(options);

    await Promise.all([
      first.tick('orbit', 'scheduler-a'),
      second.tick('orbit', 'scheduler-b'),
    ]);
    first.stop();
    second.stop();

    assert.equal(successfulClaims.length, 1);
    assert.equal(new Set(successfulClaims).size, 1);
    const row = queue.getById(rowId);
    assert.equal(row.status, 'launching');
    assert.equal(row.launch_attempt_id, successfulClaims[0]);
  } finally {
    try { queue?.getDb()?.close(); } catch { /* best effort */ }
    if (priorConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = priorConfigDir;
    if (priorApprovalStamp == null) delete process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
    else process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = priorApprovalStamp;
    rmSync(testRoot, { recursive: true, force: true });
  }
});
