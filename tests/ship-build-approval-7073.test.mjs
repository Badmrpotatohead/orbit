import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const testRoot = join(tmpdir(), `orbit-ship-build-approval-7073-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `ship-approval-${randomUUID().slice(0, 8)}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { nodeName: 'ship-test-node' },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2), 'utf8');

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
await queue.initQueue();

function receiptFor(id) {
  return queue.getDb().prepare(
    `SELECT * FROM queue_approval_receipts
      WHERE queue_row_id = ? AND event_type = 'approved'
      ORDER BY approved_at DESC, id DESC LIMIT 1`,
  ).get(id);
}

function shipBuild({ platform = 'android', track = 'production', version = '1.2.46', buildNumber = 22 } = {}) {
  return queue.enqueueBuild(project, {
    platform,
    track,
    version,
    buildNumber,
    content: `Ship ${version} to ${platform} ${track} (build #${buildNumber})`,
    metadata: { shipGroup: 'ship-1.2.46-fixture' },
    shipApproval: { actor: 'operator', nodeIdentity: 'ship-test-node' },
  });
}

test('a ship-created build is claimable through a receipt that names its exact release artifact', () => {
  const id = shipBuild();
  const row = queue.getById(id);
  const receipt = receiptFor(id);

  assert.equal(row.status, 'pending');
  assert.equal(row.dispatchEligibility.eligible, true);
  assert.equal(receipt.surface, 'ship');
  assert.equal(receipt.actor, 'operator');
  assert.deepEqual(JSON.parse(receipt.approval_context), {
    build: { buildNumber: 22, platform: 'android', project, track: 'production', version: '1.2.46' },
    kind: 'ship_build',
  });
  assert.deepEqual(row.metadata.approvalSubject.build, {
    buildNumber: 22, platform: 'android', track: 'production', version: '1.2.46',
  });
  assert.equal(queue.dequeueById(id)?.id, id);
});

test('a multi-platform ship mints one distinct receipt per selected build row', () => {
  const androidId = shipBuild({ platform: 'android', track: 'production', buildNumber: 22 });
  const iosId = shipBuild({ platform: 'ios', track: 'testflight', buildNumber: 31 });
  const androidReceipt = receiptFor(androidId);
  const iosReceipt = receiptFor(iosId);

  assert.notEqual(androidReceipt.id, iosReceipt.id);
  assert.notEqual(androidReceipt.queue_row_id, iosReceipt.queue_row_id);
  assert.deepEqual(JSON.parse(androidReceipt.approval_context).build, {
    buildNumber: 22, platform: 'android', project, track: 'production', version: '1.2.46',
  });
  assert.deepEqual(JSON.parse(iosReceipt.approval_context).build, {
    buildNumber: 31, platform: 'ios', project, track: 'testflight', version: '1.2.46',
  });
});

test('build rows outside the ship handler and non-build prompts retain the approval gate', () => {
  const buildId = queue.enqueueBuild(project, {
    platform: 'android', track: 'production', version: '1.2.46', buildNumber: 23,
  });
  const promptId = queue.enqueue(project, '[Orbit] Prompt #NEXT — ordinary prompt\ncomplexity: low\n\nDo ordinary work.', null, 'pending');

  assert.equal(receiptFor(buildId), undefined);
  assert.equal(queue.getById(buildId).dispatchEligibility.eligible, false);
  assert.equal(queue.dequeueById(buildId), null);
  assert.equal(queue.getById(buildId).status, 'pending');

  assert.equal(receiptFor(promptId), undefined);
  assert.equal(queue.getById(promptId).dispatchEligibility.eligible, false);
  assert.equal(queue.dequeueById(promptId), null);
  assert.equal(queue.getById(promptId).status, 'pending');
});

test('a failed ship receipt transaction leaves no build row or receipt behind', () => {
  const beforeRows = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  const beforeReceipts = queue.getDb().prepare('SELECT COUNT(*) AS count FROM queue_approval_receipts').get().count;

  assert.throws(() => queue.enqueueBuild(project, {
    platform: 'android', track: 'production', version: '1.2.46', buildNumber: 0,
    shipApproval: { actor: 'operator' },
  }), /Ship-created build receipt failed/);

  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeRows);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM queue_approval_receipts').get().count, beforeReceipts);
});

test('the ship endpoint explicitly supplies the human ship approval capability', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const shipRoute = source.slice(
    source.indexOf("app.post('/api/projects/:slug/ship'"),
    source.indexOf("app.post('/api/show-in-explorer'"),
  );
  assert.match(shipRoute, /queueEnqueueBuild\([\s\S]*?shipApproval:\s*\{\s*actor:\s*'operator'\s*\}/);
});
