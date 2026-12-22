import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('#6530 pre-registration retry is bounded, exactly-once, and clears active diagnostics', {
  skip: !process.versions.electron,
}, async () => {
  const root = resolve('.');
  const scratchRoot = join(root, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const configDir = mkdtempSync(join(scratchRoot, 'launch-recovery-queue-6530-'));
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot }, null, 2));
  const priorConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = configDir;
  let queue;
  try {
    queue = await import('../src/queue.js');
    await queue.initQueue();
    const id = queue.enqueue('store', '[Store] Prompt #160 — dependent task');

    const firstDeferral = queue.recordLaunchDeferral(id, {
      gate: 'index-janitor', reason: 'aborted before boot I/O admission', retryDelayMs: 60_000,
    });
    assert.deepEqual([firstDeferral.status, Boolean(firstDeferral.nextRecheckAt)], ['retrying', true]);
    const secondDeferral = queue.recordLaunchDeferral(id, {
      gate: 'index-janitor', reason: 'aborted before boot I/O admission', retryDelayMs: 60_000,
    });
    assert.equal(secondDeferral.status, 'retrying');
    const capped = queue.recordLaunchDeferral(id, {
      gate: 'index-janitor', reason: 'aborted before boot I/O admission', retryDelayMs: 60_000,
    });
    assert.deepEqual([capped.status, capped.nextRecheckAt], ['launch_failed', null]);

    const beforeRetry = queue.getById(id);
    const first = queue.retrySameRowNoWork(id, { metadata: JSON.stringify(beforeRetry.metadata), reason: 'Retry now' });
    const second = queue.retrySameRowNoWork(id, { metadata: JSON.stringify(queue.getById(id).metadata), reason: 'Retry now' });
    assert.equal(first.ok, true);
    assert.equal(queue.getById(id).status, 'pending');
    assert.equal(second.ok, false);
    assert.equal(second.code, 'ROW_NOT_RETRYABLE');
    const claimed = queue.dequeueById(id);
    assert.equal(claimed.id, id);
    assert.equal(queue.dequeueById(id), null);
    const metadata = queue.getById(id).metadata;
    assert.equal(metadata.launchPreparation, undefined);
    assert.equal(metadata.launchDeferral, undefined);
    assert.equal(metadata.manualLaunchRetry, undefined);
    const { buildNeedsYouInventory } = await import('../src/needs-you.js');
    assert.equal(buildNeedsYouInventory({ rows: [queue.getById(id)] }).needsYou.length, 0);

    const unknownOwnerId = queue.enqueue('store', '[Store] Prompt #161 — unknown owner identity');
    const unknownDeferrals = Array.from({ length: 6 }, () => queue.recordLaunchDeferral(unknownOwnerId, {
      gate: 'stale-row-ownership',
      reason: 'recorded owner process identity is unknown',
      retryDelayMs: 1,
      consumeRetryBudget: false,
    }));
    assert.equal(unknownDeferrals.every(outcome => outcome.ok && !outcome.surfaced), true);
    assert.deepEqual(unknownDeferrals.map(outcome => outcome.retryBudgetCount), [0, 0, 0, 0, 0, 0]);
    const unknownOwnerRow = queue.getById(unknownOwnerId);
    assert.equal(unknownOwnerRow.status, 'retrying');
    assert.equal(unknownOwnerRow.launch_state, 'retry_scheduled');
    assert.equal(unknownOwnerRow.launch_failure_count, 0);
    assert.equal(unknownOwnerRow.metadata.launchRetry.attempt, 0);
    assert.equal(unknownOwnerRow.metadata.launchDeferral.count, 6);
    assert.equal(unknownOwnerRow.metadata.launchDeferral.retryBudgetCount, 0);
  } finally {
    try { queue?.getDb()?.close(); } catch { /* teardown */ }
    if (priorConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = priorConfigDir;
    rmSync(configDir, { recursive: true, force: true });
  }
});
