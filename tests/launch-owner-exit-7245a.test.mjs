import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-owner-exit-7245a-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = stateRoot;

const queue = await import(`../src/queue.js?launch-owner-exit-7245a=${randomUUID()}`);
await queue.initQueue();

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('pre-registration owner exit abandons the exact attempt without charging retry budget', () => {
  const project = `launch-owner-exit-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #7245a — owner exit', null, 'pending');
  const claimed = queue.claimPromptForRunner(id, { source: 'launch-owner-exit-test' });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const attemptId = claimed.row.launch_attempt_id;

  const abandoned = queue.abandonLaunchClaim(id, 'owner exited before registration', {
    launchAttemptId: attemptId,
    failureStage: 'process_tree_assignment',
  });

  assert.equal(abandoned.changed, true, JSON.stringify(abandoned));
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).launch_attempt_id, null);
  const attempt = queue.getLaunchAttemptRecord(id, attemptId);
  assert.equal(attempt.state, 'launch_abandoned');
  assert.equal(attempt.failure_counter_applied, 0);
  assert.equal(queue.getById(id).launch_failure_count, 0);
});
