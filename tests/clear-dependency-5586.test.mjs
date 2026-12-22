import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-clear-dependency-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: {
    'orbit-test-probe': { path: testDir },
  },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { mountQueueRoutes } = await import('../src/routes/queue.js');

let clearDependencyHandler;
let resetWaitingApprovalHandler;
const spawned = [];
const app = {
  patch(path, ...callbacks) {
    if (path === '/api/queue/:id/clear-dependency') clearDependencyHandler = callbacks.at(-1);
  },
  get() {},
  post(path, ...callbacks) {
    if (path === '/api/queue/:id/reset-waiting-approval') resetWaitingApprovalHandler = callbacks.at(-1);
  },
  put() {},
  delete() {},
};

mountQueueRoutes({
  app,
  config: { projects: {}, modelTiers: {} },
  requireLocalhost() {},
  requireLocalhostOrToken() {},
  activeCodeProcesses: new Map(),
  _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {},
  spawnClaudeCode(...args) { spawned.push(args); },
  markDashboardReady() {},
  shouldEscalateLowPromptReview() { return false; },
  getExecutionSlotStatus() {
    return {
      available: true,
      constraint: null,
      project: { occupied: 0, limit: 3, available: true },
      global: { occupied: 0, limit: 4, available: true },
    };
  },
});

assert.equal(typeof clearDependencyHandler, 'function', 'clear-dependency route was not registered');
assert.equal(typeof resetWaitingApprovalHandler, 'function', 'waiting approval recovery route was not registered');

function addRow(status, preApproved) {
  const id = queue.enqueue(
    'orbit-test-probe',
    '[Orbit] Prompt #5586 — clear dependency route test\ndepends_on: 5585\n\nBody',
    JSON.stringify({
      depends_on: '5585',
      prelaunchDeferral: {
        state: 'waiting',
        reason: 'depends_on',
        waitingFor: ['Dependency #5585 is stalled-recovered'],
      },
    }),
    status,
  );
  db.prepare('UPDATE prompts SET depends_on = ?, pre_approved = ? WHERE id = ?').run('5585', preApproved, id);
  return id;
}

function metadataOf(id) {
  const raw = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id)?.metadata;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function invoke(id) {
  let statusCode = 200;
  let body;
  clearDependencyHandler(
    { params: { id: String(id) } },
    {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    },
  );
  return { statusCode, body };
}

function invokeReset(id) {
  let statusCode = 200;
  let body;
  resetWaitingApprovalHandler(
    { params: { id: String(id) } },
    {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    },
  );
  return { statusCode, body };
}

test('pending row clears dependency without changing approval state', () => {
  const id = addRow('pending', 1);
  const result = invoke(id);
  const row = db.prepare('SELECT status, pre_approved, depends_on, content FROM prompts WHERE id = ?').get(id);

  assert.equal(result.statusCode, 200);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.depends_on, null);
  assert.doesNotMatch(row.content, /^depends_on:/im);
});

test('all other pre-launch statuses remain eligible and keep their status', () => {
  for (const status of ['pending_approval', 'pending_review', 'staged', 'staged-approved']) {
    const id = addRow(status, 1);
    const result = invoke(id);
    const row = db.prepare('SELECT status, pre_approved, depends_on FROM prompts WHERE id = ?').get(id);

    assert.equal(result.statusCode, 200, status);
    assert.equal(row.status, status, status);
    assert.equal(row.pre_approved, 1, status);
    assert.equal(row.depends_on, null, status);
  }
});

test('running row is rejected with a clear started message', () => {
  const id = addRow('running', 1);
  const result = invoke(id);
  const row = db.prepare('SELECT status, pre_approved, depends_on FROM prompts WHERE id = ?').get(id);

  assert.equal(result.statusCode, 409);
  assert.match(result.body.error, /prompt has already started/i);
  assert.equal(row.status, 'running');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.depends_on, '5585');
});

test('waiting pre-approved row releases to pending and keeps approval', () => {
  const id = addRow('waiting', 1);
  spawned.length = 0;
  const result = invoke(id);
  const row = db.prepare('SELECT status, pre_approved, depends_on, approval_receipt_id FROM prompts WHERE id = ?').get(id);
  const meta = metadataOf(id);

  assert.equal(result.statusCode, 200);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.depends_on, null);
  assert.equal(meta.prelaunchDeferral, undefined);
  assert.ok(row.approval_receipt_id, 'already-approved row must keep a dispatch receipt');
  assert.deepEqual(spawned, [['orbit-test-probe', 'queue']]);
  assert.equal(result.body.launched, true);
});

test('waiting unapproved row releases to pending approval without changing approval state', () => {
  const id = addRow('waiting', 0);
  spawned.length = 0;
  const result = invoke(id);
  const row = db.prepare('SELECT status, pre_approved, depends_on FROM prompts WHERE id = ?').get(id);
  const meta = metadataOf(id);

  assert.equal(result.statusCode, 200);
  assert.equal(row.status, 'pending_approval');
  assert.equal(row.pre_approved, 0);
  assert.equal(row.depends_on, null);
  assert.equal(meta.prelaunchDeferral, undefined);
  assert.equal(spawned.length, 0);
  assert.equal(result.body.launched, false);
});

test('pending pre-approved row with stale waiting deferral clears the hold without a second approval', () => {
  const id = addRow('pending', 1);
  spawned.length = 0;
  const result = invoke(id);
  const row = db.prepare('SELECT status, pre_approved, depends_on, approval_receipt_id FROM prompts WHERE id = ?').get(id);
  const meta = metadataOf(id);

  assert.equal(result.statusCode, 200);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.depends_on, null);
  assert.equal(meta.prelaunchDeferral, undefined);
  assert.ok(row.approval_receipt_id);
  assert.deepEqual(spawned, [['orbit-test-probe', 'queue']]);
});

test('receipt-less Waiting recovery returns the row to Launchpad and refuses approved rows', () => {
  const missingReceiptId = addRow('waiting', 1);
  const recovered = invokeReset(missingReceiptId);
  const recoveredRow = db.prepare('SELECT status, pre_approved FROM prompts WHERE id = ?').get(missingReceiptId);
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.body.status, 'pending_approval');
  assert.equal(recoveredRow.status, 'pending_approval');
  assert.equal(recoveredRow.pre_approved, 0);

  const approvedId = queue.enqueue(
    'orbit-test-probe',
    '[Orbit] Prompt #5586 — receipt-backed waiting recovery test\ndepends_on: 5585\n\nBody',
    null,
    'pending_approval',
  );
  queue.setWaiting(approvedId, ['5585'], { preApproved: false });
  assert.equal(queue.approvePrompt(approvedId, { actor: 'operator', surface: 'dashboard' }).ok, true);
  const refused = invokeReset(approvedId);
  assert.equal(refused.statusCode, 409);
  assert.match(refused.body.error, /verified approval receipt/i);
});

test.after(() => {
  try { db.close(); } catch { /* best-effort cleanup */ }
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});
