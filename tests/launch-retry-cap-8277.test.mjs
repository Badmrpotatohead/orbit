import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const scratch = resolve('.orbit/tmp'); mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'retry-cap-8277-'));
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root,
  projects: { fixture: { path: root, settings: {} } }, settings: {} }));
const { createAuthorityRouteHarness } = await import('./helpers/approval-handler-harness.mjs');
const authority = await createAuthorityRouteHarness();
const { queue } = authority;
const { attachLaunchAttemptHistory } = await import('../src/launch-attempt-settlement.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
const { buildQueueAllPayload } = await import('../src/queue-all-builder.js');
test.after(() => queue.getDb().close());

test('recorded deterministic pre-work crashes stop at the existing bounded retry policy', async () => {
  const id = queue.enqueue('fixture', '[Fixture] Prompt #8277 — deterministic crash\ncomplexity: low\naudit: false', null, 'pending_approval');
  await authority.native.execute(authority.native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }));
  let now = new Date();
  for (let n = 1; n <= 3; n++) {
    const claim = queue.claimPromptForRunner(id, { source: 'retry-cap-fixture', now });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    const result = queue.recordLaunchAttemptFailure(id, 'preload crashed before task work', {
      launchAttemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by,
      failureStage: 'process_spawn', failureClass: 'hard_provisioning_failure',
      maxAttempts: 3, now, approvalAuthority: 'approved',
      dependencyDecision: { nextStatus: 'retrying', reason: 'launch-infrastructure-failure' },
    });
    if (n < 3) { assert.equal(result.exhausted, false); now = new Date(result.nextRecheckAt); }
    else assert.equal(result.exhausted, true);
  }
  const row = queue.getById(id);
  assert.equal(row.status, 'launch_failed');
  assert.equal(queue.claimPromptForRunner(id, { source: 'unexpected-fourth' }).ok, false);
  attachLaunchAttemptHistory(queue.getDb(), [row]);
  assert.equal(row.launchAttempts.length, 3);
  assert.ok(row.launchAttempts.every(attempt => attempt.reason === 'preload crashed before task work'));
  const dbReader = createQueueAllDbReader(queue.getDb());
  const snapshot = dbReader.readSnapshot({ showAll: true });
  assert.equal(snapshot.rows.find(entry => entry.id === id).launchAttempts.length, 3);
  const payload = buildQueueAllPayload({ dbReader, params: { showAll: true }, config: authority.live });
  assert.equal(JSON.parse(payload.body).items.find(item => item.queueRowId === id).launchAttempts.length, 3);
});
