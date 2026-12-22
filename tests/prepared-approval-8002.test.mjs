import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { executePreparedApproval, normalizePreparedApprovalRequest } from '../electron/native-prepared-approval.js';
import { createNativeApprovalController } from '../electron/native-approval-confirmation.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-prepared-8002-'));
writeFileSync(join(root, 'auth.js'), 'export const allowed = false;');
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
} }));
const queue = await import('../src/queue.js');
const config = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { resolveDispatchApproval, computeApprovalSubjectHash } = await import('../src/dispatch-approval-authority.js');
await queue.initQueue();
const db = queue.getDb();
test.after(async () => {
  db.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
});
function fixture(confirm = async () => true) {
  const id = queue.enqueue('fixture', '[Fixture] Prompt #NEXT — prepared intent\ncomplexity: low\n\nFixture.', null, 'pending_approval');
  const calls = [];
  const service = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: confirm });
  return { id, calls, service, requestJson: async (path, method, body) => {
    calls.push({ path, method, body });
    await Promise.resolve();
    if (!path.endsWith('/prepare-native-approval')) return { success: true };
    const coordinator = path.match(/^\/coordinators\/(\d+)\//);
    const campaign = path.match(/^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)\//);
    const identity = coordinator ? { coordinatorId: Number(coordinator[1]) }
      : { fixId: path.match(/^\/api\/security\/fixes\/([^/]+)\//)?.[1] || 'campaign-fix', previewHash: body.previewHash,
        ...(campaign ? { planId: campaign[1], stepId: Number(campaign[2]) } : {}) };
    const metadata = coordinator ? { coordinatorApprovalPlan: identity } : { security: {
      fixId: identity.fixId, previewHash: identity.previewHash, findingId: 'finding', projectRoot: root, oneApproval: true,
      beforeFiles: { 'auth.js': createHash('sha256').update('export const allowed = false;').digest('hex') },
    } };
    db.prepare('UPDATE prompts SET metadata=? WHERE id=?').run(JSON.stringify(metadata), id);
    return { project: 'fixture', rowId: id, ...identity, subjectHash: computeApprovalSubjectHash(row(id)) };
  } };
}
const row = id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id);

test('coordinator saves captured edits, prepares, grants native receipt, and starts through fixed routes', async () => {
  const f = fixture();
  const intent = { action: 'prepared-approval', kind: 'coordinator', id: 12,
    planEdits: { sharedContext: 'chosen context', subtasks: [] } };
  const pending = executePreparedApproval(intent, f);
  intent.planEdits.sharedContext = 'later unrelated edit';
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls.map(c => [c.path, c.method]), [
    ['/coordinators/12/plan', 'PATCH'], ['/coordinators/12/prepare-native-approval', 'POST'], ['/coordinators/12/approve-gate1', 'POST'],
  ]);
  assert.equal(f.calls[0].body.sharedContext, 'chosen context');
  assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
  assert.equal('operationId' in result, false);
});

for (const kind of ['security-fix', 'security-step']) test(`${kind} retains preview hash and dispatches the exact native-approved queue row`, async () => {
  const f = fixture();
  const intent = { action: 'prepared-approval', kind, previewHash: 'reviewed-hash',
    ...(kind === 'security-fix' ? { id: 'fix-id' } : { planId: 'plan-id', stepId: 2 }) };
  await executePreparedApproval(intent, f);
  const base = kind === 'security-fix' ? '/api/security/fixes/fix-id' : '/api/security/plans/plan-id/steps/2';
  assert.deepEqual(f.calls.map(c => c.path), [`${base}/prepare-native-approval`, `${base}/approve`, `/queue/fixture/${f.id}/dispatch-approved`]);
  assert.equal(f.calls[0].body.previewHash, 'reviewed-hash');
  assert.equal(f.calls[1].body.previewHash, 'reviewed-hash');
  assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
});

test('Security coverage lost after native commit withholds dispatch and preserves truthful saved approval', async () => {
  const f = fixture();
  const result = await executePreparedApproval({ action: 'prepared-approval', kind: 'security-fix', id: 'fix-id', previewHash: 'reviewed-hash' }, {
    ...f, requestJson: async (...args) => {
      if (args[0].endsWith('/approve')) throw new Error('Vault coverage incomplete');
      if (args[0].endsWith('/dispatch-approved')) assert.fail('incomplete coverage cannot dispatch');
      return f.requestJson(...args);
    },
  });
  assert.equal(result.approved, true); assert.equal(result.ok, false);
  assert.match(result.result.error, /Approval was saved.*Vault coverage incomplete/);
  assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts WHERE queue_row_id=?').get(f.id).n, 1);
});

test('lost focused context, refused confirmation and changed subject never reach dispatch', async () => {
  for (const mode of ['context', 'refusal', 'changed-subject']) {
    let f;
    f = fixture(async () => {
      if (mode === 'changed-subject') db.prepare('UPDATE prompts SET content=? WHERE id=?').run('unrelated edit', f.id);
      return mode !== 'refusal';
    });
    let valid = true;
    const requestJson = async (...args) => { const result = await f.requestJson(...args); if (mode === 'context') valid = false; return result; };
    await assert.rejects(executePreparedApproval({ action: 'prepared-approval', kind: 'coordinator', id: 13 }, {
      ...f, requestJson, validateContext: () => { if (!valid) throw new Error('focused context lost'); },
    }), /context lost|not committed|subject changed/);
    assert.equal(f.calls.length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts WHERE queue_row_id=?').get(f.id).n, 0);
  }
});

test('prepared requests cannot supply network routes, methods, arbitrary kinds or missing preview identity', () => {
  for (const request of [
    { action: 'prepared-approval', kind: 'coordinator', id: 1, url: '/queue/other/approve' },
    { action: 'prepared-approval', kind: 'coordinator', id: 1, method: 'DELETE' },
    { action: 'prepared-approval', kind: 'anything', id: 1 },
    { action: 'prepared-approval', kind: 'security-fix', id: 'fix' },
  ]) assert.throws(() => normalizePreparedApprovalRequest(request));
});

test('preparation cannot substitute another entity, row or changed content for the reviewed subject', async () => {
  for (const change of ['entity', 'row', 'content', 'missing-hash']) {
    const f = fixture();
    const wrong = queue.enqueue('fixture', 'Unrelated work', null, 'pending_approval');
    await assert.rejects(executePreparedApproval({ action: 'prepared-approval', kind: 'coordinator', id: 14 }, {
      ...f, requestJson: async (...args) => {
        const result = await f.requestJson(...args);
        if (change === 'entity') result.coordinatorId = 99;
        if (change === 'row') result.rowId = wrong;
        if (change === 'content') db.prepare('UPDATE prompts SET content=? WHERE id=?').run('Substituted work', f.id);
        if (change === 'missing-hash') delete result.subjectHash;
        return result;
      },
    }), /identity|subject changed|exact approval row/);
    assert.equal(f.calls.length, 1);
    for (const id of [f.id, wrong]) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts WHERE queue_row_id=?').get(id).n, 0);
  }
});

test('coordinator source staging reuses the exact plan but refuses edited staged content and scope', () => {
  for (const mutation of ['content', 'scope']) {
    const created = queue.createCoordinatorWithSubtasks({ project: 'fixture', projectPath: root, title: 'Exact plan',
      shared_context: 'Bound context', subtasks: [{ title: 'Child', prompt: 'Implement the child', phase: 1 }] });
    const initial = queue.stageCoordinatorApproval(created.coordinatorId);
    assert.equal(initial.coordinatorId, created.coordinatorId);
    assert.equal(initial.subjectHash, computeApprovalSubjectHash(row(initial.rowId)));
    assert.deepEqual(queue.stageCoordinatorApproval(created.coordinatorId), initial);
    if (mutation === 'content') db.prepare('UPDATE prompts SET content=? WHERE id=?').run('Changed approved work', initial.rowId);
    else {
      const metadata = JSON.parse(row(initial.rowId).metadata);
      metadata.attachments = [{ path: 'unreviewed-file.js' }];
      db.prepare('UPDATE prompts SET metadata=? WHERE id=?').run(JSON.stringify(metadata), initial.rowId);
    }
    assert.throws(() => queue.stageCoordinatorApproval(created.coordinatorId), /no longer matches/);
  }
});

test('native controller preserves factual prepared result and commits without a second dialog', async () => {
  const f = fixture();
  const frame = { url: 'http://127.0.0.1:4853/' };
  const webContents = { mainFrame: frame, isDestroyed: () => false };
  const window = { webContents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853',
    createService: confirmNative => createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative }),
    executePreparedApproval: (intent, service, validateContext) => executePreparedApproval(intent, { service, validateContext, requestJson: f.requestJson }),
    showMessageBox: () => assert.fail('the approval click must not open another dialog'),
  });
  const result = await controller.request({ sender: webContents, senderFrame: frame }, { action: 'prepared-approval', kind: 'coordinator', id: 15 });
  assert.equal(result.ok, true);
  assert.equal(result.result.success, true);
  assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
  assert.equal('operationId' in result, false);
  assert.equal('receipts' in result, false);
});

test('execution response failure retains saved approval and reports uncertainty', async () => {
  const f = fixture();
  const result = await executePreparedApproval({ action: 'prepared-approval', kind: 'coordinator', id: 16 }, {
    ...f, requestJson: async (...args) => {
      if (args[0].endsWith('/approve-gate1')) throw new Error('connection lost');
      return f.requestJson(...args);
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.approved, true);
  assert.match(result.result.error, /Approval was saved/);
  assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
});

test('#8006 frame loss after commit and explicit execution refusal retain saved approval', async () => {
  for (const mode of ['frame-lost', 'refused']) {
    let valid = true;
    const f = fixture(async () => { if (mode === 'frame-lost') valid = false; return true; });
    const result = await executePreparedApproval({ action: 'prepared-approval', kind: 'coordinator', id: 17 }, {
      ...f, validateContext: () => { if (!valid) throw new Error('Frame changed'); },
      requestJson: (...args) => args[0].endsWith('/approve-gate1')
        ? Promise.resolve({ success: false, error: 'Execution refused' }) : f.requestJson(...args),
    });
    assert.equal(result.approved, true); assert.equal(result.ok, false);
    assert.match(result.result.error, /Approval was saved/);
    assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
  }
});

test('shared renderer submission captures each prepared intent before any network await', async () => {
  const core = createRequire(import.meta.url)('../src/modules/approval-submission.cjs');
  const old = globalThis.orbit;
  try {
    for (const [url, expected] of [
      ['/coordinators/12/approve-gate1', { kind: 'coordinator', id: 12 }],
      ['/api/security/fixes/fix-id/approve', { kind: 'security-fix', id: 'fix-id', previewHash: 'hash' }],
      ['/api/security/plans/plan-id/steps/2/approve', { kind: 'security-step', planId: 'plan-id', stepId: 2, previewHash: 'hash' }],
    ]) {
      const calls = [];
      globalThis.orbit = { approval: { requestNative: async intent => { calls.push(intent); await Promise.resolve(); return { ok: true, result: { success: true } }; } } };
      const pending = core.submitApproval({ url, init: { body: JSON.stringify({ previewHash: 'hash' }) },
        fetchImpl: () => assert.fail('renderer must not prepare or approve over HTTP') });
      assert.deepEqual(calls, [{ action: 'prepared-approval', ...expected }]);
      assert.equal((await pending).outcome, core.OUTCOME.CONFIRMED);
    }
  } finally { globalThis.orbit = old; }
});

test('lost prepared IPC response cannot report an already saved approval as rejected', async () => {
  const f = fixture();
  const core = createRequire(import.meta.url)('../src/modules/approval-submission.cjs');
  const old = globalThis.orbit;
  globalThis.orbit = { approval: { requestNative: async intent => {
    await executePreparedApproval(intent, f);
    throw new Error('IPC response lost');
  } } };
  try {
    const result = await core.submitApproval({ url: '/coordinators/19/approve-gate1' });
    assert.equal(result.outcome, core.OUTCOME.UNCERTAIN);
    assert.equal(result.nativeError, true);
    assert.equal(resolveDispatchApproval(row(f.id), { db }).authority, 'human_approved');
  } finally { globalThis.orbit = old; }
});
