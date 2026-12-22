import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #8453 — a retry keeps its approval when Orbit's only change to the prompt is the
// `audit: false` header line it adds to a prompt that never declared an audit answer.
const root = mkdtempSync(join(tmpdir(), 'orbit-retry-audit-header-'));
const configDir = join(root, 'config');
mkdirSync(configDir);
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {},
  projects: { fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } } } }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handles close on process exit. */ } });
const queue = await import('../src/queue.js');
const authority = await import('../src/dispatch-approval-authority.js');
const config = await import('../src/config.js');
const { isOrbitAuditFalseHeaderInsertion, buildGeneratedPromptHeader, parsePromptAuditDeclaration } = await import('../src/prompt-contract.js');
const { createRetrySuccessorWithDb } = await import('../src/retry-successor.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
await queue.initQueue();
const db = queue.getDb();

const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid').all(id);
const native = () => createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
async function nativeApprove(id) {
  const service = native();
  return service.execute(service.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }));
}
// A queued prompt written before the header contract: no `audit:` line.
const NO_AUDIT = (number, extra = '') => `[Fixture] Prompt #${number} — retry subject\ncomplexity: low\n${extra}\nBody.`;
async function approvedFailed(content) {
  const id = queue.enqueue('fixture', content, null, 'pending_approval');
  await nativeApprove(id);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
  return id;
}
const policyOff = { enabled: false };

test('header predicate: only the Orbit-inserted audit: false line qualifies', () => {
  const before = '[Fixture] Prompt #1 — t\ncomplexity: low\n\nBody.';
  const after = '[Fixture] Prompt #1 — t\ncomplexity: low\naudit: false\n\nBody.';
  assert.equal(isOrbitAuditFalseHeaderInsertion(before, after), true);
  assert.equal(isOrbitAuditFalseHeaderInsertion(before, buildGeneratedPromptHeader(before)), true);
  const withDeps = '[Fixture] Prompt #1 — t\ncomplexity: low\ndepends_on: #9\n\nBody.';
  assert.equal(isOrbitAuditFalseHeaderInsertion(withDeps, buildGeneratedPromptHeader(withDeps)), true);
  const refused = {
    'unchanged': [before, before],
    'audit: true': [before, after.replace('audit: false', 'audit: true')],
    'changed body': [before, after.replace('Body.', 'Other body.')],
    'changed title': [before, after.replace('— t', '— other')],
    'changed complexity': [before, after.replace('complexity: low', 'complexity: high')],
    'extra header line': [before, after.replace('audit: false', 'audit: false\ndepends_on: #9')],
    'audit line in the body': [before, `${before}\naudit: false`],
    'audit line out of position': [before, '[Fixture] Prompt #1 — t\naudit: false\ncomplexity: low\n\nBody.'],
    'source already declared audit': [after, after.replace('audit: false', 'audit: false\naudit: false')],
    'source declared audit: true': [after.replace('false', 'true'), after.replace('false', 'true')],
    'inserted complexity as well': ['[Fixture] Prompt #1 — t\n\nBody.', buildGeneratedPromptHeader('[Fixture] Prompt #1 — t\n\nBody.')],
    'inserted title as well': ['complexity: low\n\nBody.', buildGeneratedPromptHeader('complexity: low\n\nBody.', { project: 'Fixture' })],
    'CRLF normalised': [before.replace(/\n/g, '\r\n'), after],
  };
  for (const [name, [a, b]] of Object.entries(refused)) assert.equal(isOrbitAuditFalseHeaderInsertion(a, b), false, name);
  assert.equal(parsePromptAuditDeclaration(after), false);
});

test('native-approved prompt without an audit line, retried unchanged, keeps human approval', async () => {
  const id = await approvedFailed(NO_AUDIT(88101));
  const source = row(id);
  assert.equal(parsePromptAuditDeclaration(source.content), null);
  const retry = createRetrySuccessorWithDb(db, id, { project: 'fixture', projectPolicy: policyOff });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.approvalInherited, true);
  assert.equal(retry.requiresApproval, false);
  const successor = row(retry.newId);
  assert.equal(successor.status, 'pending');
  // The one content difference is the inserted line (plus Orbit's own relabel of the title).
  assert.equal(successor.content.replace('\naudit: false', '').replace(/#88101\w*/, '#88101'), source.content);
  assert.equal(parsePromptAuditDeclaration(successor.content), false);
  const resolution = authority.resolveDispatchApproval(successor, { db });
  assert.equal(resolution.authority, 'human_approved');
  // The carried receipt is a child of the operator's own native receipt.
  const sourceReceipt = receipts(id)[0];
  const carried = receipts(retry.newId)[0];
  assert.equal(carried.parent_receipt_id, sourceReceipt.id);
  assert.equal(carried.event_type, 'approved');
  assert.equal(carried.surface, 'native');
  assert.equal(JSON.parse(carried.approval_context).kind, 'orbit_retry_audit_header');
  assert.equal(JSON.parse(carried.approval_context).sourceReceiptId, sourceReceipt.id);
  assert.equal(queue.claimPromptForRunner(retry.newId).ok, true);
});

test('a header that already declares audit retries with a plain byte-identical carry', async () => {
  const id = await approvedFailed('[Fixture] Prompt #88102 — declared\ncomplexity: low\naudit: false\n\nBody.');
  const retry = createRetrySuccessorWithDb(db, id, { project: 'fixture', projectPolicy: policyOff });
  assert.equal(retry.approvalInherited, true);
  assert.equal(JSON.parse(receipts(retry.newId)[0].approval_context || 'null'), null);
  assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'human_approved');
});

test('any other difference between source and successor requires fresh approval', async () => {
  const sourceContent = NO_AUDIT(88103);
  const id = await approvedFailed(sourceContent);
  const base = row(id).content;
  const insertedAudit = base.replace('complexity: low\n', 'complexity: low\naudit: false\n');
  assert.notEqual(insertedAudit, base);
  const variants = {
    'changed body': insertedAudit.replace('Body.', 'Changed body.'),
    'changed title': insertedAudit.replace('retry subject', 'a different subject'),
    'changed complexity': insertedAudit.replace('complexity: low', 'complexity: high'),
    'audit: true': insertedAudit.replace('audit: false', 'audit: true'),
    'extra header line': insertedAudit.replace('audit: false', 'audit: false\ndepends_on: #1'),
    'audit line left in the body': `${base}\naudit: false`,
  };
  const successorFor = (content) => {
    const sid = queue.enqueue('fixture', content, null, 'pending_approval');
    db.prepare('UPDATE prompts SET retry_of_queue_id = ?, parent_queue_row_id = ? WHERE id = ?').run(id, id, sid);
    return sid;
  };
  for (const [name, content] of Object.entries(variants)) {
    const sid = successorFor(content);
    const result = authority.inheritQueueApproval(db, { sourceRowId: id, successorRowId: sid, projectPolicy: policyOff });
    assert.equal(result.inherited, false, name);
    assert.equal(result.requiresApproval, true, name);
    assert.equal(result.reason, 'approval-subject-changed', name);
    assert.equal(receipts(sid).length, 0, name);
    assert.equal(authority.resolveDispatchApproval(row(sid), { db }).authority, 'missing', name);
  }
  // Control: the same lineage with exactly the inserted line does inherit.
  const control = authority.inheritQueueApproval(db, { sourceRowId: id, successorRowId: successorFor(insertedAudit), projectPolicy: policyOff });
  assert.equal(control.inherited, true, control.error);
  assert.equal(control.auditHeaderCarried, true);

  // A source with no complexity line gets BOTH lines inserted by the header
  // generator, so Orbit's change is more than the audit line: fresh approval.
  const bare = await approvedFailed('[Fixture] Prompt #88104 — no complexity\n\nBody.');
  const bareRetry = createRetrySuccessorWithDb(db, bare, { project: 'fixture', projectPolicy: policyOff });
  assert.equal(bareRetry.ok, true, bareRetry.error);
  assert.equal(bareRetry.approvalInherited, false);
  assert.equal(bareRetry.requiresApproval, true);
  assert.equal(row(bareRetry.newId).status, 'pending_approval');
  assert.equal(row(bareRetry.newId).approval_receipt_id, null);
});

test('editing a carried successor after the carry makes its approval stale', async () => {
  const id = await approvedFailed(NO_AUDIT(88105));
  const retry = createRetrySuccessorWithDb(db, id, { project: 'fixture', projectPolicy: policyOff });
  assert.equal(retry.approvalInherited, true);
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(`${row(retry.newId).content}\nExtra instruction.`, retry.newId);
  assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'stale');
  assert.equal(queue.claimPromptForRunner(retry.newId).ok, false);
});

test('revoking the source invalidates an audit-carried successor', async () => {
  const id = await approvedFailed(NO_AUDIT(88106));
  const retry = createRetrySuccessorWithDb(db, id, { project: 'fixture', projectPolicy: policyOff });
  assert.equal(retry.approvalInherited, true);
  assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'human_approved');
  const source = receipts(id)[0];
  db.prepare("INSERT INTO queue_approval_receipts (id, queue_row_id, project_id, approval_subject_hash, event_type, actor, surface) VALUES (?, ?, ?, ?, 'revoked', 'operator', 'native')")
    .run('revoked-8453-source', id, 'fixture', source.approval_subject_hash);
  const after = authority.resolveDispatchApproval(row(retry.newId), { db });
  assert.equal(after.authority, 'invalid');
  assert.equal(after.reason, 'delegated_parent_inactive');
  assert.equal(queue.claimPromptForRunner(retry.newId).ok, false);
});

test('policy-approved source inherits as policy approval and loses it when the policy is turned off', async () => {
  const service = native();
  await service.execute(service.prepare({ action: 'enable-policy', project: 'fixture' }));
  try {
    const id = queue.enqueue('fixture', NO_AUDIT(88107), null, 'pending_approval');
    const approved = queue.approvePrompt(id, { actor: 'operator', surface: 'dashboard' });
    assert.equal(approved.ok, true, approved.error);
    assert.equal(receipts(id)[0].event_type, 'auto_approved_by_policy');
    db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
    const retry = createRetrySuccessorWithDb(db, id, {
      project: 'fixture',
      projectPolicy: { enabled: true, settingKey: 'dispatchWithoutHumanApproval', observedValue: true },
    });
    assert.equal(retry.ok, true, retry.error);
    assert.equal(retry.approvalInherited, true);
    const receipt = receipts(retry.newId)[0];
    assert.equal(receipt.event_type, 'auto_approved_by_policy');
    assert.equal(receipt.surface, 'policy_claim');
    assert.equal(receipt.parent_receipt_id, receipts(id)[0].id);
    assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'policy_auto_approved');
    config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
    const off = authority.resolveDispatchApproval(row(retry.newId), { db });
    assert.equal(off.authority, 'invalid');
    // The successor's receipt is a child of the policy receipt, which is what lost authority.
    assert.equal(off.reason, 'delegated_parent_authority_invalid');
  } finally {
    config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
  }
});
