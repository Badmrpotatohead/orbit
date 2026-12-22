import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const testRoot = join(tmpdir(), `orbit-dispatch-approval-6511-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `approval-${randomUUID().slice(0, 8)}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  projectsRoot: testRoot,
  settings: { nodeName: 'ChrisPC' },
  projects: {
    [project]: {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: false },
    },
  },
}, null, 2), 'utf8');

process.on('exit', async () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { invalidateConfigCache } = await import('../src/config.js');
const queue = await import('../src/queue.js');
const authority = await import('../src/dispatch-approval-authority.js');
await queue.initQueue();
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const service = createNativeApprovalService({ db: queue.getDb(), confirmNative: async () => true });
async function nativeApprove(id, options = {}) {
  const operation = service.prepare({ action: 'approve', project, rowIds: [id] });
  const result = await service.execute(operation);
  return { ...result, row: queue.getById(id), receipt: receipts(id).at(-1) };
}
async function nativeApproveAll(project, options = {}) {
  const ids = queue.getDb().prepare("SELECT id FROM prompts WHERE project = ? AND status IN ('pending_approval','pending_review') ORDER BY id").all(project).map(row => row.id);
  if (!ids.length) return 0;
  const result = await service.execute(service.prepare({ action: 'approve', project, rowIds: ids }));
  return result.receipts.length;
}


function promptBody(title, extra = '') {
  return [
    `[Orbit] Prompt #NEXT — ${title}`,
    'complexity: low',
    '',
    extra || 'Do the work described in this prompt.',
  ].join('\n');
}

function coordinatorBody() {
  return [
    '[Orbit] Prompt #NEXT — coordinator parent',
    'coordinator: true',
    'complexity: high',
    '',
    '## Phase 1:',
    '**Subtask 1 — Build A**',
    'Implement module A only.',
    '',
    '## Phase 2:',
    '**Subtask 1 — Build B**',
    'Implement module B only.',
  ].join('\n');
}

function setProjectPolicy(enabled) {
  const path = join(orbitDir, 'config.json');
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  cfg.projects[project].settings = {
    ...(cfg.projects[project].settings || {}),
    dispatchWithoutHumanApproval: enabled,
  };
  writeFileSync(path, JSON.stringify(cfg, null, 2), 'utf8');
  invalidateConfigCache({ drop: true, source: 'test-policy-change' });
}

function receipts(id) {
  return queue.getDb().prepare(
    'SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid',
  ).all(id);
}

function audits(id) {
  return queue.getDb().prepare(
    'SELECT * FROM queue_dispatch_approval_audit WHERE queue_row_id = ? ORDER BY id',
  ).all(id);
}

test('THE EXPLOIT REGRESSION: raw pending write cannot claim, launch, or mint a receipt', async () => {
  const id = queue.enqueue(project, promptBody('exploit row'), null, 'pending_approval');
  assert.equal(queue.getById(id).status, 'pending_approval');
  queue.getDb().prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(id);
  assert.equal(queue.getDb().prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'pending');

  const decorated = queue.getById(id);
  assert.equal(decorated.dispatchEligibility.eligible, false);
  assert.equal(decorated.dispatchEligibility.reason, 'approval_receipt_missing');

  assert.equal(queue.dequeue(project), null);
  assert.equal(queue.dequeueById(id), null);
  const claim = queue.claimPromptForRunner(id, { source: 'exploit-regression' });
  assert.equal(claim.ok, false);
  assert.equal(claim.reason, 'approval-receipt-missing');
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(receipts(id).length, 0);
  assert.ok(audits(id).some((row) => row.event === 'refused'));
  assert.equal(queue.getById(id).launch_failure_count || 0, 0);
});

test('dashboard approve writes an attributed receipt and then dispatches', async () => {
  const id = queue.enqueue(project, promptBody('human approve'), null, 'pending_approval');
  const approved = (await nativeApprove(id, { actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' }));
  assert.equal(approved.ok, true);
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).review_ack, 1);
  assert.equal(queue.getById(id).review_skipped, 0);
  assert.equal(queue.getById(id).review_status, 'acknowledged');
  const receipt = receipts(id).at(-1);
  assert.equal(receipt.event_type, 'approved');
  assert.equal(receipt.actor, 'operator');
  assert.equal(receipt.surface, 'native');
  assert.equal(receipt.node_identity, null);
  const claimed = queue.dequeue(project);
  assert.equal(claimed.id, id);
  assert.equal(queue.getById(id).status, 'launching');
  assert.equal(queue.getById(id).metadata.resolvedRunner, 'claude');
  assert.equal(queue.getById(id).metadata.executionMode, 'standard');
  assert.deepEqual(queue.getById(id).metadata.approvalSubject, {
    content: promptBody('human approve'),
    project,
    expectedOutcome: 'commit',
    outcomePaths: '[]',
    dependsOn: '',
    reviewVerdict: null,
    reviewText: '',
    complexity: 'low',
    model: null,
    runner: null,
    executionMode: 'standard',
    attachments: [],
    coordinatorAnswer: null,
  });
  const transition = queue.getDb().prepare(`
    SELECT actor, source FROM prompt_state_transitions
     WHERE queue_row_id = ? AND from_status = 'pending_approval' AND to_status = 'pending'
     ORDER BY id DESC LIMIT 1
  `).get(id);
  assert.equal(transition.actor, 'operator');
  assert.match(String(transition.source || ''), /approval-receipt/);
});

test('approve-all goes through the receipt service', async () => {
  const id = queue.enqueue(project, promptBody('approve all'), null, 'pending_approval');
  assert.equal(await nativeApproveAll(project, { actor: 'operator', surface: 'approve_all' }), 1);
  const receipt = receipts(id).at(-1);
  assert.equal(receipt.surface, 'native');
  assert.equal(queue.getById(id).status, 'pending');
});

test('waiting approval survives dependency release and dispatches without a second approval', async () => {
  const id = queue.enqueue(project, promptBody('waiting approval journey'), null, 'pending_approval');
  queue.setWaiting(id, ['6510'], { preApproved: false });

  const approved = (await nativeApprove(id, { actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' }));
  assert.equal(approved.ok, true);
  let row = queue.getById(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.review_ack, 1);
  assert.equal(row.review_skipped, 0);
  assert.equal(row.review_status, 'acknowledged');
  assert.equal(row.dispatchEligibility.eligible, true);
  assert.equal(receipts(id).filter(receipt => receipt.event_type === 'approved').length, 1);

  assert.equal(queue.releaseFromWaiting(id), true);
  row = queue.getById(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.dispatchEligibility.eligible, true);

  const claimed = queue.dequeueById(id);
  assert.equal(claimed.id, id);
  assert.equal(queue.getById(id).status, 'launching');
  assert.equal(queue.dequeueById(id), null);
});

test('session_bootstrap failure preserves the exact approval for bounded automatic retry', async () => {
  const id = queue.enqueue(project, promptBody('session bootstrap retry'), null, 'pending_approval');
  const approved = (await nativeApprove(id, { actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' }));
  assert.equal(approved.ok, true);
  const claimed = queue.dequeueById(id, { now: new Date('2026-08-23T12:00:00.000Z') });
  assert.equal(claimed.id, id);

  const failure = queue.recordLaunchAttemptFailure(id, 'session_bootstrap timed out before process registration', {
    launchAttemptId: claimed.launch_attempt_id,
    claimedBy: claimed.claimed_by,
    failureStage: 'session_bootstrap',
    maxAttempts: 3,
    baseBackoffMs: 1_000,
    maxBackoffMs: 4_000,
    now: new Date('2026-08-23T12:00:01.000Z'),
    approvalAuthority: 'human_approved',
    dependencyDecision: {
      nextStatus: 'pending',
      reason: 'dependencies-satisfied-and-approved',
      approvalAuthority: 'human_approved',
      evaluations: [{ dependency: '6584', satisfied: true, resolvedState: 'SHIPPED', reason: 'queue-completed' }],
    },
  });
  assert.equal(failure.changed, true);
  assert.equal(failure.nextRecheckAt, '2026-08-23T12:00:02.000Z');

  const retrying = queue.getById(id);
  assert.equal(retrying.status, 'retrying');
  assert.equal(retrying.dispatchEligibility.eligible, true);
  assert.equal(retrying.dispatchApprovalAuthority, 'human_approved');
  assert.ok(retrying.approval_receipt_id);
  assert.equal(retrying.metadata.launchRetry.recoveryDecision.nextEligibleAction, 'automatic-launch-retry');
  assert.equal(retrying.metadata.launchRetry.recoveryDecision.dependencies[0].state, 'SHIPPED');
  assert.equal(queue.dequeueById(id, { now: new Date('2026-08-23T12:00:01.999Z') }), null);
  assert.equal(queue.dequeueById(id, { now: new Date(failure.nextRecheckAt) }).id, id);
  assert.equal(queue.dequeueById(id, { now: new Date(failure.nextRecheckAt) }), null);
});

test('empty dependency evidence never persists an empty Waiting for message', async () => {
  const id = queue.enqueue(project, promptBody('nonempty waiting explanation'), null, 'pending_approval');
  queue.setWaiting(id, [], { preApproved: false, reason: 'depends_on' });
  const row = queue.getById(id);

  assert.equal(row.status, 'waiting');
  assert.equal(row.metadata.prelaunchDeferral.waitingReason, 'Waiting for dependency evidence to become available.');
  assert.doesNotMatch(row.metadata.prelaunchDeferral.waitingReason, /^Waiting for:\s*$/i);
});

test('legacy waiting flag cannot manufacture a receipt on dependency release', async () => {
  const id = queue.enqueue(project, promptBody('legacy waiting approval'), null, 'pending_approval');
  queue.setWaiting(id, ['6510'], { preApproved: false });
  queue.getDb().prepare('UPDATE prompts SET pre_approved = 1 WHERE id = ?').run(id);
  assert.equal(receipts(id).length, 0);

  assert.equal(queue.releaseFromWaiting(id), false);
  const row = queue.getById(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.dispatchApprovalAuthority, 'legacy_unverified');
  assert.equal(receipts(id).length, 0);
  assert.equal(queue.dequeueById(id), null);
});

test('undo waiting approval revokes its receipt and prevents dispatch after release', async () => {
  const id = queue.enqueue(project, promptBody('undo waiting approval'), null, 'pending_approval');
  queue.setWaiting(id, ['6510'], { preApproved: false });
  assert.equal((await nativeApprove(id)).ok, true);
  assert.equal(queue.setWaitingPreApproval(id, false, { actor: 'operator', surface: 'dashboard' }).code, 'native_confirmation_required');
  const preview = authority.previewApprovalRevocation(queue.getDb(), { project, receiptIds: [receipts(id).at(-1).id] });
  await service.execute(service.prepare({ action: 'revoke', project, receiptIds: preview.receiptIds, previewDigest: preview.digest }));

  const waiting = queue.getById(id);
  assert.equal(waiting.pre_approved, 0);
  assert.equal(waiting.dispatchEligibility.eligible, false);
  assert.equal(receipts(id).at(-1).event_type, 'revoked');

  queue.releaseFromWaiting(id);
  assert.equal(queue.getById(id).dispatchEligibility.eligible, false);
  assert.equal(queue.dequeueById(id), null);
});

test('restart migration holds pre-receipt waiting and released rows for manual approval', async () => {
  const legacyDb = new Database(':memory:');
  legacyDb.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      content TEXT,
      status TEXT NOT NULL,
      pre_approved INTEGER NOT NULL DEFAULT 0,
      depends_on TEXT,
      expected_outcome TEXT,
      metadata TEXT,
      approval_requirement TEXT,
      approval_policy_version INTEGER NOT NULL DEFAULT 1,
      approval_receipt_id TEXT,
      approval_subject_hash TEXT
    );
    CREATE TABLE queue_approval_schema_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      grandfather_migration_at TEXT,
      grandfathered_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE prompt_state_transitions (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER NOT NULL,
      from_status TEXT,
      to_status TEXT
    );
    INSERT INTO queue_approval_schema_state (id, grandfather_migration_at, grandfathered_count)
    VALUES (1, '2026-08-18T00:00:00.000Z', 0);
    INSERT INTO prompts (
      id, project, prompt_number, content, status, pre_approved, expected_outcome, metadata,
      approval_policy_version
    ) VALUES (
      88, 'marketing', '8', '[Marketing] Prompt #8 — waiting migration', 'waiting', 1,
      'commit', '{}', 1
    );
    INSERT INTO prompts (
      id, project, prompt_number, content, status, pre_approved, depends_on,
      expected_outcome, metadata, approval_policy_version
    ) VALUES (
      89, 'marketing', '9', '[Marketing] Prompt #9 — released before restart', 'pending', 0, '8',
      'commit', '{}', 1
    );
    INSERT INTO prompts (
      id, project, prompt_number, content, status, pre_approved, depends_on,
      expected_outcome, metadata, approval_policy_version
    ) VALUES (
      90, 'marketing', '10', '[Marketing] Prompt #10 — never approved', 'pending', 0, '9',
      'commit', '{}', 1
    );
    INSERT INTO prompt_state_transitions (id, queue_row_id, from_status, to_status)
    VALUES
      (1, 89, 'pending_approval', 'waiting'),
      (2, 89, 'waiting', 'pending'),
      (3, 90, 'waiting', 'pending');
    INSERT INTO prompts (id, project, prompt_number, content, status, pre_approved, expected_outcome, metadata)
    VALUES (91, 'marketing', '11', 'terminal history', 'completed', 1, 'commit', '{}');
  `);

  const migration = authority.ensureDispatchApprovalSchema(legacyDb);
  const row = legacyDb.prepare('SELECT * FROM prompts WHERE id = 88').get();
  const released = legacyDb.prepare('SELECT * FROM prompts WHERE id = 89').get();
  const neverApproved = legacyDb.prepare('SELECT * FROM prompts WHERE id = 90').get();
  const state = legacyDb.prepare('SELECT * FROM queue_approval_schema_state WHERE id = 1').get();
  assert.equal(migration.legacyUnverified, 3);
  assert.equal(row.status, 'pending_approval');
  assert.equal(row.approval_receipt_id, null);
  assert.equal(authority.resolveDispatchApproval(row, { db: legacyDb }).authority, 'legacy_unverified');
  assert.equal(released.status, 'pending_approval');
  assert.equal(released.approval_receipt_id, null);
  assert.equal(authority.resolveDispatchApproval(released, { db: legacyDb }).authority, 'legacy_unverified');
  assert.equal(neverApproved.approval_receipt_id, null);
  assert.equal(authority.resolveDispatchApproval(neverApproved, { db: legacyDb }).authority, 'legacy_unverified');
  assert.equal(state.legacy_unverified_count, 3);
  assert.ok(state.legacy_unverified_migration_at);
  assert.equal(legacyDb.prepare('SELECT status, pre_approved FROM prompts WHERE id = 91').get().status, 'completed');
  assert.equal(legacyDb.prepare('SELECT status, pre_approved FROM prompts WHERE id = 91').get().pre_approved, 1);
  assert.equal(legacyDb.prepare('SELECT COUNT(*) AS count FROM queue_approval_receipts').get().count, 0);
});

test('dependency completion cannot authorize another subject', async () => {
  const root = queue.enqueue(project, '[Orbit] Prompt #700 — root\ncomplexity: low', null, 'pending_approval');
  const child = queue.enqueue(project, '[Orbit] Prompt #701 — child\ncomplexity: low\ndepends_on: #700', null, 'pending_approval');
  const grandchild = queue.enqueue(project, '[Orbit] Prompt #702 — grandchild\ncomplexity: low\ndepends_on: #701', null, 'pending_approval');
  queue.getDb().prepare(`UPDATE prompts SET prompt_number = '700' WHERE id = ?`).run(root);
  queue.getDb().prepare(`UPDATE prompts SET prompt_number = '701' WHERE id = ?`).run(child);
  queue.getDb().prepare(`UPDATE prompts SET prompt_number = '702' WHERE id = ?`).run(grandchild);
  queue.setWaiting(child, ['700'], { preApproved: false });
  queue.setWaiting(grandchild, ['701'], { preApproved: false });
  assert.equal((await nativeApprove(root, { actor: 'operator', surface: 'dashboard' })).ok, true);

  const cascade = queue.preApproveWaitingDependencyChain(project, ['700']);
  assert.deepEqual(cascade.ids, []);
  assert.equal(queue.getById(child).dispatchEligibility.eligible, false);
  assert.equal(queue.getById(grandchild).dispatchEligibility.eligible, false);
  for (const id of cascade.ids) {
    const row = queue.getById(id);
    assert.equal(row.pre_approved, 1);
    assert.equal(row.dispatchEligibility.eligible, true);
    assert.equal(receipts(id).filter(receipt => receipt.event_type === 'approved').length, 1);
  }
});

test('mutating the prompt body stales the human receipt and blocks dispatch', async () => {
  const id = queue.enqueue(project, promptBody('bound payload'), null, 'pending_approval');
  assert.equal((await nativeApprove(id, { actor: 'operator', surface: 'dashboard' })).ok, true);
  assert.equal(queue.updateContent(id, promptBody('bound payload mutated', 'Changed after approval.')).ok, true);
  const resolution = authority.resolveDispatchApproval(queue.getById(id), { db: queue.getDb() });
  assert.equal(resolution.authority, 'stale');
  const claim = queue.claimPromptForRunner(id, { source: 'stale-payload' });
  assert.equal(claim.ok, false);
  assert.equal(claim.reason, 'approval-change-requires-approval');
  assert.equal(queue.getById(id).status, 'pending_approval');
  assert.equal(queue.getById(id).metadata.needsYou.actionLabel, 'Approve & run');
});

test('a parked needs-input answer keeps the human approval receipt valid, while a body edit does not', async () => {
  const id = queue.enqueue(project, promptBody('parked response'), null, 'pending_approval');
  assert.equal((await nativeApprove(id, { actor: 'operator', surface: 'dashboard' })).ok, true);
  const approved = queue.getById(id);
  const receiptHash = approved.approval_subject_hash;
  queue.markNeedsInput(id, 'Is the required file present?', '{"orbit":"needs_input","question":"Is the required file present?"}');

  assert.equal(queue.resumeParkedNeedsInput(id, 'Yes, it is present now.'), true);
  const answered = queue.getById(id);
  assert.equal(answered.approval_subject_hash, receiptHash);
  assert.equal(authority.resolveDispatchApproval(answered, { db: queue.getDb() }).authority, 'human_approved');
  const claim = queue.claimPromptForRunner(id, { source: 'parked-answer' });
  assert.equal(claim.ok, true, 'the answered row dispatches without a new approval');

  queue.getDb().prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(id);
  assert.equal(queue.updateContent(id, promptBody('parked response edited after answer')).ok, true);
  assert.equal(authority.resolveDispatchApproval(queue.getById(id), { db: queue.getDb() }).authority, 'stale');
});

test('routing restamps never invalidate an approval; content edits still do', async () => {
  // CHRIS'S RULING 8/21: "if I approved it, I approved it." Model/runner are
  // launch-time routing facts excluded from the approval subject, so a
  // classifier restamp or fallback-model retry never bounces an approved
  // prompt back to pending_approval. A change to what the operator actually
  // reviewed (the content) still surfaces as a named change.
  const base = {
    project,
    content: promptBody('stable routing'),
    expected_outcome: 'commit',
    model: null,
    metadata: JSON.stringify({ complexity: 'low' }),
  };
  const restamped = {
    ...base,
    model: 'gpt-5.6-luna',
    metadata: JSON.stringify({
      complexity: 'low',
      resolvedModel: 'gpt-5.6-luna',
      resolvedRunner: 'codex',
      launchRunner: 'codex',
    }),
  };
  assert.equal(
    authority.computeApprovalSubjectHash(restamped),
    authority.computeApprovalSubjectHash(base),
  );
  const edited = { ...base, content: promptBody('stable routing — but edited after approval') };
  assert.notEqual(
    authority.computeApprovalSubjectHash(edited),
    authority.computeApprovalSubjectHash(base),
  );
});

test('#8401 native HTTP/browser upgrade cannot inherit a v1 receipt through metadata edits', async () => {
  const id = queue.enqueue(project, promptBody('native capability approval'), null, 'pending_approval');
  queue.updateMetadata(id, { nativeVerification: { version: 1, kind: 'postgres16-firebase-auth' } });
  assert.equal((await nativeApprove(id)).ok, true);
  assert.equal(queue.getById(id).dispatchEligibility.eligible, true);
  queue.updateMetadata(id, { nativeVerification: { version: 2, kind: 'postgres16-firebase-auth-http-browser' } });
  assert.equal(queue.dequeueById(id), null);
  assert.equal(queue.getById(id).status, 'pending_approval');
  assert.match(queue.getById(id).error, /nativeVerification/);
  assert.equal((await nativeApprove(id)).ok, true);
  assert.equal(queue.getById(id).dispatchEligibility.eligible, true);
});

test('developer setting ON records a policy receipt at claim time; OFF refuses', async () => {
  setProjectPolicy(true);
  const onId = queue.enqueue(project, promptBody('policy on'), null, 'pending_approval');
  queue.getDb().prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(onId);
  const claimed = queue.claimPromptForRunner(onId, { source: 'policy-on' });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const receipt = receipts(onId).at(-1);
  assert.equal(receipt.event_type, 'auto_approved_by_policy');
  assert.equal(receipt.policy_setting_key, 'dispatchWithoutHumanApproval');
  assert.equal(String(receipt.policy_setting_value), 'true');
  assert.equal(queue.getById(onId).status, 'launching');

  setProjectPolicy(false);
  const offId = queue.enqueue(project, promptBody('policy off'), null, 'pending_approval');
  queue.getDb().prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(offId);
  const refused = queue.claimPromptForRunner(offId, { source: 'policy-off' });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'approval-receipt-missing');
});

test('turning the setting off invalidates future policy dispatch immediately', async () => {
  setProjectPolicy(true);
  const id = queue.enqueue(project, promptBody('policy flip'), null, 'pending');
  setProjectPolicy(false);
  const claim = queue.claimPromptForRunner(id, { source: 'policy-flip' });
  assert.equal(claim.ok, false);
  assert.ok(['approval-receipt-missing', 'approval-receipt-invalid'].includes(claim.reason));
});

test('pre-existing rows without durable proof remain unverified and require manual approval', async () => {
  const isolated = join(testRoot, `gf-${randomUUID()}.db`);
  const db = new Database(isolated);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      expected_outcome TEXT DEFAULT 'commit',
      metadata TEXT
    );
    INSERT INTO prompts (id, project, content, status) VALUES
      (1, 'legacy', 'old one', 'pending'),
      (2, 'legacy', 'old two', 'pending_approval');
  `);
  const result = authority.ensureDispatchApprovalSchema(db);
  assert.equal(result.legacyUnverified, 2);
  const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  assert.equal(row.approval_requirement, 'legacy_unverified');
  assert.equal(row.status, 'pending_approval');
  const resolution = authority.resolveDispatchApproval(row, { db });
  assert.equal(resolution.authority, 'legacy_unverified');
  assert.equal(authority.buildDispatchEligibility(resolution).eligible, false);
  db.close();
});

test('denormalized receipt id, browser metadata, and legacy labels do not prove approval', async () => {
  const id = queue.enqueue(project, promptBody('unproven browser approval'), null, 'pending_approval');
  const db = queue.getDb();
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  db.prepare(`UPDATE prompts SET status = 'pending', pre_approved = 1,
    approval_receipt_id = 'old-browser-receipt', approval_subject_hash = ?,
    metadata = ?, approval_requirement = 'grandfathered_pre_receipt', approval_policy_version = 0
    WHERE id = ?`).run(authority.computeApprovalSubjectHash(row), JSON.stringify({
    approvalSubject: { content: row.content },
    approvedBy: 'operator', approvalSurface: 'dashboard', browserApproved: true,
  }), id);
  const resolution = authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id), { db });
  assert.equal(resolution.authority, 'legacy_unverified');
  assert.equal(authority.buildDispatchApprovalProjection(resolution).approvalReconciliation.state, 'legacy_unverified');
  assert.equal(queue.claimPromptForRunner(id, { source: 'unverified-browser' }).ok, false);
  assert.equal(receipts(id).length, 0);
  assert.equal(authority.confirmPolicyAutoApprovalAtClaim(db, row, {
    enabled: true, settingKey: 'dispatchWithoutHumanApproval', observedValue: true,
  }).ok, false);
  assert.equal((await nativeApprove(id, { actor: 'operator', surface: 'dashboard' })).ok, true);
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id), { db }).authority, 'human_approved');
});

test('metadata reconciliation cannot authorize a changed approval subject', async () => {
  const id = queue.enqueue(project, promptBody('original subject'), null, 'pending_approval');
  assert.equal((await nativeApprove(id, { actor: 'operator', surface: 'dashboard' })).ok, true);
  const db = queue.getDb();
  const before = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const changedContent = promptBody('different subject');
  const changedHash = authority.computeApprovalSubjectHash({ ...before, content: changedContent });
  const metadata = JSON.parse(before.metadata || '{}');
  metadata.approvalLegacyRunnerReconciliation = {
    reason: 'late-default-runner-resolution',
    previousSubjectHash: before.approval_subject_hash,
    currentSubjectHash: changedHash,
  };
  db.prepare('UPDATE prompts SET content = ?, metadata = ? WHERE id = ?')
    .run(changedContent, JSON.stringify(metadata), id);
  const resolution = authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id), { db });
  assert.equal(resolution.authority, 'stale');
  assert.equal(queue.claimPromptForRunner(id, { source: 'forged-reconciliation' }).ok, false);
});

test('revoked parent blocks waiting cascade and retry inheritance', async () => {
  const db = queue.getDb();
  const root = queue.enqueue(project, promptBody('revoked root'), null, 'pending_approval');
  db.prepare("UPDATE prompts SET prompt_number = '9700' WHERE id = ?").run(root);
  assert.equal((await nativeApprove(root, { actor: 'operator', surface: 'dashboard' })).ok, true);
  const child = queue.enqueue(project, promptBody('dependent on revoked root'), null, 'pending_approval');
  db.prepare("UPDATE prompts SET prompt_number = '9701' WHERE id = ?").run(child);
  queue.setWaiting(child, ['9700'], { preApproved: false });
  const revoked = authority.revokeQueueApproval(db, {
    rowId: root, actor: 'operator', surface: 'dashboard', allowedStatuses: ['pending'],
  });
  assert.equal(revoked.ok, true);
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(root), { db }).authority, 'invalid');
  assert.deepEqual(queue.preApproveWaitingDependencyChain(project, ['9700']).ids, []);
  assert.equal(receipts(child).length, 0);
  const successor = queue.enqueue(project, promptBody('revoked root'), null, 'pending_approval');
  db.prepare('UPDATE prompts SET retry_of_queue_id = ? WHERE id = ?').run(root, successor);
  const inherited = authority.inheritQueueApproval(db, { sourceRowId: root, successorRowId: successor });
  assert.equal(inherited.inherited, false);
  assert.equal(receipts(successor).length, 0);
});

test('delegated child loses authority when parent subject changes or approval is revoked', async () => {
  const db = queue.getDb();
  const parentId = queue.enqueue(project, coordinatorBody(), null, 'pending_approval');
  assert.equal((await nativeApprove(parentId, { actor: 'operator', surface: 'dashboard' })).ok, true);
  const childId = queue.enqueue(project, '[Orbit] Prompt #NEXT — child A\ncomplexity: high\n\nImplement module A only.', null, 'pending');
  const delegated = authority.issueDelegatedChildReceipt(db, {
    parentRow: db.prepare('SELECT * FROM prompts WHERE id = ?').get(parentId),
    childRow: db.prepare('SELECT * FROM prompts WHERE id = ?').get(childId),
  });
  assert.equal(delegated.ok, true, delegated.error);
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(childId), { db }).authority, 'human_approved');
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(promptBody('changed parent scope'), parentId);
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(parentId), { db }).authority, 'stale');
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(childId), { db }).authority, 'invalid');
  assert.equal(queue.claimPromptForRunner(childId, { source: 'stale-parent' }).ok, false);
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(coordinatorBody(), parentId);
  assert.equal(authority.revokeQueueApproval(db, {
    rowId: parentId, actor: 'operator', surface: 'dashboard', allowedStatuses: ['pending'],
  }).ok, true);
  assert.equal(authority.resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(childId), { db }).authority, 'invalid');
});

test('a requeued row does not inherit the parent approval receipt', async () => {
  const id = queue.enqueue(project, promptBody('requeue parent'), null, 'pending_approval');
  assert.equal((await nativeApprove(id, { actor: 'operator', surface: 'dashboard' })).ok, true);
  queue.getDb().prepare(`UPDATE prompts SET status = 'failed', verdict = 'failed' WHERE id = ?`).run(id);
  const result = queue.requeue(id);
  assert.equal(result.ok, true);
  const child = queue.getById(result.newId);
  assert.notEqual(child.approval_receipt_id, queue.getById(id).approval_receipt_id);
  const childReceipts = receipts(result.newId);
  const parentReceipts = receipts(id);
  assert.ok(!childReceipts.some((row) => parentReceipts.some((parent) => parent.id === row.id)));
  const claim = queue.claimPromptForRunner(result.newId, { source: 'requeue-inherit' });
  assert.equal(claim.ok, false);
});

test('a coordinator child cannot execute content beyond the parent approved operation', async () => {
  const parentId = queue.enqueue(project, coordinatorBody(), null, 'pending_approval');
  assert.equal((await nativeApprove(parentId, { actor: 'operator', surface: 'dashboard' })).ok, true);
  const allowed = queue.enqueue(project, [
    '[Orbit] Prompt #NEXT — child A',
    'complexity: high',
    '',
    'Implement module A only.',
  ].join('\n'), null, 'pending');
  const delegated = authority.issueDelegatedChildReceipt(queue.getDb(), {
    parentRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(parentId),
    childRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(allowed),
  });
  assert.equal(delegated.ok, true, delegated.error);

  const extra = queue.enqueue(project, [
    '[Orbit] Prompt #NEXT — extra child',
    'complexity: high',
    '',
    'Rewrite the entire repository and deploy production.',
  ].join('\n'), null, 'pending');
  const refused = authority.issueDelegatedChildReceipt(queue.getDb(), {
    parentRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(parentId),
    childRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(extra),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'child_exceeds_parent_operation');
  const extraClaim = queue.claimPromptForRunner(extra, { source: 'coord-exceed' });
  assert.equal(extraClaim.ok, false);

  for (const content of [
    '[Orbit] Prompt #NEXT — child A\ncomplexity: high\n\nImplement module A only.\nAlso deploy production.',
    '[Orbit] Prompt #NEXT — child A\ncomplexity: high\n\nImplement module A',
  ]) {
    const altered = queue.enqueue(project, content, null, 'pending');
    const result = authority.issueDelegatedChildReceipt(queue.getDb(), {
      parentRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(parentId),
      childRow: queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(altered),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'child_exceeds_parent_operation');
  }
});

test('crash safety: no claim path writes launching before a durable receipt', async () => {
  const claimSrc = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const fnStart = claimSrc.indexOf('function _claimPromptForRunnerWithDbInTransaction');
  const fnEnd = claimSrc.indexOf('function _claimPromptForRunnerWithDb(', fnStart + 10);
  const body = claimSrc.slice(fnStart, fnEnd);
  const approvalAt = body.indexOf('evaluateClaimDispatchApproval');
  const launchingAt = body.indexOf("SET status = 'launching'");
  assert.ok(approvalAt > 0, 'claim evaluates approval authority');
  assert.ok(launchingAt > approvalAt, 'launching write is after the receipt check');
  assert.match(body, /same claim transaction|inside this claim transaction|policy auto-approval cannot land after/i);
});

test('policy receipt cannot be written after the row is already launching', async () => {
  const id = queue.enqueue(project, promptBody('already launching'), null, 'pending_approval');
  queue.getDb().prepare(`UPDATE prompts SET status = 'launching' WHERE id = ?`).run(id);
  const created = authority.confirmPolicyAutoApprovalAtClaim(
    queue.getDb(),
    queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(id),
    { enabled: true, settingKey: 'dispatchWithoutHumanApproval', observedValue: true },
  );
  assert.equal(created.ok, false);
  assert.equal(created.error, 'already_launching');
  assert.equal(receipts(id).length, 0);
});

test('held pending rows stay pending and become approvable without changing status first', async () => {
  const id = queue.enqueue(project, promptBody('held pending'), null, 'pending');
  const decorated = queue.getById(id);
  assert.equal(decorated.status, 'pending');
  assert.equal(decorated.dispatchEligibility.eligible, false);
  const approved = (await nativeApprove(id, { actor: 'operator', surface: 'dashboard' }));
  assert.equal(approved.ok, true);
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).review_ack, 1);
  assert.equal(queue.getById(id).review_status, 'acknowledged');
  assert.equal(queue.getById(id).dispatchEligibility.eligible, true);
});

test('UI copy and setting avoid security theater', async () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const authoritySrc = readFileSync(new URL('../src/dispatch-approval-authority.js', import.meta.url), 'utf8');
  // 9e6f32e93 deliberately removed the approval-hold banner from pipeline
  // cards; the Approve & run action now lives in the Needs You decision
  // minted by transitionStaleApprovalToActionable. Pin its absence from
  // cards and its presence in the authority module.
  assert.doesNotMatch(pipeline, /Approval needed\. This prompt is ready/);
  assert.match(authoritySrc, /Approve & run/);
  assert.match(dashboard, /Allow this project to run prompts without asking first/);
  assert.match(dashboard, /Advanced setting\. Off by default\./);
  assert.match(dashboard, /psm-dispatch-without-human-approval/);
  assert.doesNotMatch(pipeline, /secure approval|tamper-proof|verified approval/i);
  assert.doesNotMatch(dashboard, /secure approval|tamper-proof/i);
  assert.match(authoritySrc, /not a security[\s\S]*boundary/);
  assert.match(authoritySrc, /not tamper-proof/);
});
