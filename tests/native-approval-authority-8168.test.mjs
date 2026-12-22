import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-native-authority-'));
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
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');
await queue.initQueue();
const db = queue.getDb();
const routes = new Map();
const launches = [];
const app = Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map(method => [method,
  (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
mountQueueRoutes({ app, config: config.loadConfig(), requireLocalhost() {}, requireLocalhostOrToken() {},
  requireLocalhostOrTokenOrSivantsJwt() {}, activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {}, spawnClaudeCode(...args) { launches.push(args); }, markDashboardReady() {},
  isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
  parsePromptNumber(content) { return String(content).match(/#(\d+)/)?.[1] || null; },
  shouldEscalateLowPromptReview() { return false; },
  getExecutionSlotStatus() { return { available: true, constraint: null,
    project: { available: true, occupied: 0, limit: 3 }, global: { available: true, occupied: 0, limit: 4 } }; },
});
const add = title => queue.enqueue('fixture', `[Fixture] Prompt #NEXT — ${title}\ncomplexity: low\n\nBody.`, null, 'pending_approval');
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid').all(id);
function service(confirmNative = async () => true) {
  return createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative });
}
async function routeApprove(id, cdp) {
  let status = 200, body;
  await routes.get('post /queue/:project/:id/approve')({ params: { project: 'fixture', id: String(id) }, body: {},
    headers: { origin: 'http://localhost:4853', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors',
      'x-orbit-actor': 'operator', 'x-orbit-surface': 'dashboard', authorization: 'Bearer fixture', 'x-orbit-cdp': String(cdp) },
  }, { status(code) { status = code; return this; }, json(value) { body = value; return this; } });
  return { status, body };
}

test('real route: forged human requests leave row, receipt and launcher unchanged', async () => {
  for (const cdp of [false, true]) {
    const id = add('forged');
    const before = row(id), beforeLaunch = launches.length;
    const result = await routeApprove(id, cdp);
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'automated_approval_not_permitted');
    assert.deepEqual(row(id), before);
    assert.equal(receipts(id).length, 0);
    assert.equal(launches.length, beforeLaunch);
  }
});
test('cancel never consumes queue or receipt state', async () => {
  const id = add('cancel'), before = row(id);
  const native = service(async () => false);
  assert.equal((await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }))).cancelled, true);
  assert.deepEqual(row(id), before);
  assert.equal(receipts(id).length, 0);
});
test('native exact batch commits once; lost-response retry survives a new service instance', async () => {
  let confirms = 0;
  const native = service(async subject => { confirms++; assert.equal(Object.isFrozen(subject.rows[0]), true); return true; });
  const ids = [add('batch-a'), add('batch-b')];
  const operation = native.prepare({ action: 'approve', project: 'fixture', rowIds: ids });
  const [result, duplicate] = await Promise.all([native.execute(operation), native.execute(operation)]);
  assert.deepEqual(duplicate, result);
  assert.equal(confirms, 1);
  assert.deepEqual(await service(async () => { throw new Error('must not reconfirm'); }).execute(operation), result);
  ids.forEach(id => { assert.equal(receipts(id).length, 1); assert.equal(receipts(id)[0].surface, 'native');
    assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved'); });
  await assert.rejects(native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [...ids].reverse(), operationId: operation.operationId })), /another subject/);
  await assert.rejects(native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [...ids, add('extra')], operationId: operation.operationId })), /another subject/);
});
test('a changed displayed member invalidates the entire batch', async () => {
  const ids = [add('stable'), add('changed')];
  const before = row(ids[0]);
  const native = service(async () => { db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run('material change', ids[1]); return true; });
  const operation = native.prepare({ action: 'approve', project: 'fixture', rowIds: ids });
  await assert.rejects(native.execute(operation), /changed during confirmation/);
  assert.deepEqual(row(ids[0]), before);
  ids.forEach(id => assert.equal(receipts(id).length, 0));
});
test('receipt or operation write failure rolls back row, receipt and operation together', async () => {
  const id = add('rollback'), before = row(id);
  db.exec("CREATE TRIGGER reject_native_commit BEFORE INSERT ON native_approval_operations BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  const native = service();
  const operation = native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] });
  try { await assert.rejects(native.execute(operation), /injected failure/); }
  finally { db.exec('DROP TRIGGER reject_native_commit'); }
  assert.deepEqual(row(id), before);
  assert.equal(receipts(id).length, 0);
  assert.equal(db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(operation.operationId), undefined);
  assert.equal((await native.execute(operation)).ok, true);
});
test('claim/final launch revalidation refuses a revoked source before recording a launch', async () => {
  const id = add('launch-boundary'), native = service();
  await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }));
  const claim = queue.claimPromptForRunner(id);
  assert.equal(claim.ok, true);
  assert.equal(queue.validateFinalLaunchAuthority(id, claim.row.launch_attempt_id).allowed, true);
  const approval = receipts(id)[0];
  db.prepare("INSERT INTO queue_approval_receipts (id, queue_row_id, project_id, approval_subject_hash, event_type, actor, surface) VALUES (?, ?, ?, ?, 'revoked', 'operator', 'native')")
    .run('revoked-launch-fixture', id, 'fixture', approval.approval_subject_hash);
  const beforeLaunch = launches.length;
  if (queue.validateFinalLaunchAuthority(id, claim.row.launch_attempt_id).allowed) launches.push(id);
  assert.equal(launches.length, beforeLaunch);
  assert.equal(queue.markLaunchRunning(id, { launchAttemptId: claim.row.launch_attempt_id, pid: 1 }), false);
});
test('the sole policy setting permits automation with policy evidence only', async () => {
  const native = service();
  await native.execute(native.prepare({ action: 'enable-policy', project: 'fixture' }));
  const id = add('policy-automation');
  const result = queue.approvePrompt(id, { actor: 'operator', surface: 'dashboard' });
  assert.equal(result.ok, true, result.error);
  assert.equal(receipts(id)[0].event_type, 'auto_approved_by_policy');
  assert.equal(receipts(id)[0].surface, 'policy_claim');
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'policy_auto_approved');
  config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'invalid');
});
test('native retry inheritance retains source evidence and loses authority when its source is revoked', async () => {
  const { createRetrySuccessorWithDb } = await import('../src/retry-successor.js');
  const id = queue.enqueue('fixture', '[Fixture] Prompt #88001 — retry subject\ncomplexity: low\n\nBody.', null, 'pending_approval');
  const native = service();
  await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }));
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
  const retry = createRetrySuccessorWithDb(db, id, { project: 'fixture', projectPolicy: { enabled: false } });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.approvalInherited, true);
  assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'human_approved');
  assert.equal(receipts(retry.newId).at(-1).parent_receipt_id, receipts(id)[0].id);
  const source = receipts(id)[0];
  db.prepare("INSERT INTO queue_approval_receipts (id, queue_row_id, project_id, approval_subject_hash, event_type, actor, surface) VALUES (?, ?, ?, ?, 'revoked', 'operator', 'native')")
    .run('revoked-retry-source', id, 'fixture', source.approval_subject_hash);
  assert.equal(authority.resolveDispatchApproval(row(retry.newId), { db }).authority, 'invalid');
  assert.equal(queue.claimPromptForRunner(retry.newId).ok, false);
});
test('setting and row operations cannot reuse one identity across actions', async () => {
  const native = service(), id = add('identity');
  const approval = native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] });
  await native.execute(approval);
  await assert.rejects(native.execute(native.prepare({ action: 'enable-policy', project: 'fixture', operationId: approval.operationId })), /another subject/);
});
test('project replacement and material review changes invalidate native evidence', async () => {
  const native = service(), id = add('review-subject');
  await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [id] }));
  db.prepare('UPDATE prompts SET review_text = ? WHERE id = ?').run('New material review finding', id);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'stale');
  db.prepare('UPDATE prompts SET review_text = NULL WHERE id = ?').run(id);
  const prior = config.loadConfig().projects.fixture;
  config.mutateConfig(cfg => { cfg.projects.fixture = { ...cfg.projects.fixture, id: 'project-replacement' }; });
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'legacy_unverified');
  config.mutateConfig(cfg => { cfg.projects.fixture = prior; });
});
test('only approval events can use the granting operation', () => {
  const id = add('invalid-event'), before = row(id);
  for (const eventType of ['revoked', 'superseded', 'unknown']) {
    assert.equal(authority.approveQueueRow(db, { rowId: id, actor: 'operator', surface: 'dashboard', eventType }).ok, false);
    assert.deepEqual(row(id), before);
    assert.equal(receipts(id).length, 0);
  }
});
test('setting protocol is atomic/idempotent and rejects subject changes', async () => {
  const native = service();
  const operation = native.prepare({ action: 'enable-policy', project: 'fixture' });
  const result = await native.execute(operation);
  assert.deepEqual(await service(async () => { throw new Error('replayed confirmation'); }).execute(operation), result);
  config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
  assert.deepEqual(await native.execute(operation), result);
  assert.equal(config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, false);
  const changed = service(async () => { config.mutateConfig(cfg => { cfg.projects.fixture.display_name = 'changed'; }); return true; });
  await assert.rejects(changed.execute(changed.prepare({ action: 'enable-policy', project: 'fixture' })), /changed during confirmation/);
  assert.equal(JSON.parse(readFileSync(join(configDir, 'config.json'))).projects.fixture.settings.dispatchWithoutHumanApproval, false);
});
