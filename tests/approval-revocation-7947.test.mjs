import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthorityRouteHarness, extractFunction } from './helpers/approval-handler-harness.mjs';
import { createNativeApprovalController, nativeApprovalDialogOptions } from '../electron/native-approval-confirmation.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-revocation-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  other: { path: root, settings: { dispatchWithoutHumanApproval: false } },
} }));
const h = await createAuthorityRouteHarness();
const authority = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handles */ } });
const row = id => h.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const events = id => h.db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid').all(id);
const add = (status = 'pending_approval', project = 'fixture') =>
  h.queue.enqueue(project, '[Fixture] Prompt #NEXT — graph test\ncomplexity: low\n\nExact fixture work.', null, status);
const service = (confirmNative = async () => true) => createNativeApprovalService({ db: h.db,
  configAuthority: h.config.nativeConfigAuthority, confirmNative, bootCdpState: { active: false, port: null } });
const approve = async ids => {
  const s = service(); return s.execute(s.prepare({ action: 'approve', project: 'fixture', rowIds: ids }));
};
const preview = receiptIds => authority.previewApprovalRevocation(h.db, { project: 'fixture', receiptIds });
const operation = (s, p) => s.prepare({ action: 'revoke', project: p.project, receiptIds: p.receiptIds, previewDigest: p.digest });
const snapshot = () => JSON.stringify({ rows: h.db.prepare('SELECT * FROM prompts ORDER BY id').all(),
  events: h.db.prepare('SELECT * FROM queue_approval_receipts ORDER BY rowid').all(),
  audit: h.db.prepare('SELECT * FROM queue_dispatch_approval_audit ORDER BY id').all(),
  operations: h.db.prepare('SELECT * FROM native_approval_operations ORDER BY operation_id').all() });
async function child(source, status = 'pending_approval', retry = false) {
  const id = add();
  h.db.prepare(`UPDATE prompts SET content = ?, ${retry ? 'retry_of_queue_id' : 'parent_queue_row_id'} = ? WHERE id = ?`).run(row(source).content, source, id);
  const result = authority.inheritQueueApproval(h.db, { sourceRowId: source, successorRowId: id });
  assert.equal(result.inherited, true, JSON.stringify(result));
  h.db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status === 'pending_approval' ? 'pending' : status, id);
  return id;
}

test('real preview handler is deterministic/read-only and rejects cross-project or duplicate receipt identities', async () => {
  const ids = [add(), add()]; await approve(ids);
  const receipts = ids.map(id => events(id).at(-1).id), before = snapshot();
  const result = await h.invoke('get /queue/:project/approval-revocation-preview', {
    params: { project: 'fixture' }, query: { receiptIds: JSON.stringify(receipts) } });
  assert.equal(result.status, 200); assert.deepEqual(result.body, preview([...receipts].reverse()));
  assert.equal(snapshot(), before); assert.equal(result.body.unlaunched.length, 2);
  for (const selection of [[receipts[0], receipts[0]], ['missing']]) assert.throws(() => preview(selection));
  const cross = await h.invoke('get /queue/:project/approval-revocation-preview', {
    params: { project: 'other' }, query: { receiptIds: JSON.stringify(receipts) } });
  assert.equal(cross.status, 409); assert.equal(snapshot(), before);
  const evidence = await h.invoke('get /queue/:project/:id/approval-evidence', { params: { project: 'fixture', id: ids[0] } });
  assert.equal(evidence.status, 200); assert.equal(evidence.body.receipts[0].id, receipts[0]);
  assert.equal(evidence.body.receipts[0].actor, events(ids[0]).at(-1).actor);
  assert.equal(evidence.body.receipts[0].approved_at, events(ids[0]).at(-1).approved_at);
  assert.equal(evidence.body.audit[0].detail.verifiedSurface, 'native');
});

test('native graph revocation preserves history/running/terminal and prevents waiting release, retry, claim and final spawn', async () => {
  const source = add(); await approve([source]); const selected = events(source).at(-1).id;
  const retry = await child(source, 'pending_approval', true), waiting = await child(retry, 'waiting');
  const running = await child(source, 'running'), terminal = await child(source, 'completed'), launching = await child(source);
  const claim = h.queue.claimPromptForRunner(launching); assert.equal(claim.ok, true);
  const beforeRunning = row(running), beforeTerminal = row(terminal), beforeLaunching = row(launching);
  const oldEvents = h.db.prepare('SELECT * FROM queue_approval_receipts ORDER BY rowid').all();
  const p = preview([selected]);
  assert.deepEqual(p.unlaunched.map(r => r.id), [source, retry, waiting]);
  assert.deepEqual(p.running.map(r => r.id), [running, launching]);
  assert.deepEqual(p.terminal.map(r => r.id), [terminal]);
  const s = service(), result = await s.execute(operation(s, p));
  assert.deepEqual(result.reparks, [source, retry, waiting]);
  assert.deepEqual(row(running), beforeRunning); assert.deepEqual(row(terminal), beforeTerminal);
  assert.deepEqual(row(launching), beforeLaunching);
  assert.deepEqual(h.db.prepare('SELECT * FROM queue_approval_receipts ORDER BY rowid').all().slice(0, oldEvents.length), oldEvents);
  for (const id of [source, retry, waiting, running, terminal, launching]) {
    assert.equal(events(id).at(-1).event_type, 'revoked');
    assert.equal(authority.resolveDispatchApproval(row(id), { db: h.db }).authority, 'invalid');
  }
  for (const id of result.reparks) { assert.equal(row(id).status, 'pending_approval'); assert.equal(h.queue.claimPromptForRunner(id).ok, false); }
  assert.equal(h.queue.releaseFromWaiting(waiting), false);
  const successor = add(); h.db.prepare('UPDATE prompts SET content = ?, parent_queue_row_id = ? WHERE id = ?').run(row(source).content, source, successor);
  assert.equal(authority.inheritQueueApproval(h.db, { sourceRowId: source, successorRowId: successor }).inherited, false);
  const launches = h.launches.length;
  if (h.queue.validateFinalLaunchAuthority(launching, claim.row.launch_attempt_id).allowed) h.launches.push(['unexpected']);
  assert.equal(h.launches.length, launches);
  const refusal = JSON.parse(h.db.prepare("SELECT detail FROM queue_dispatch_approval_audit WHERE queue_row_id = ? AND event = 'refused' ORDER BY id DESC").get(launching).detail);
  assert.equal(refusal.receiptEvent, 'revoked'); assert.equal(refusal.revocationLineage.previewDigest, p.digest);
});

test('native cancellation, stale row/graph/policy/identity snapshots and foreign capability cannot mutate the graph', async () => {
  const source = add(); await approve([source]); const selected = events(source).at(-1).id;
  const p = preview([selected]), before = snapshot(), cancelled = service(async () => false);
  assert.equal((await cancelled.execute(operation(cancelled, p))).cancelled, true); assert.equal(snapshot(), before);
  assert.throws(() => authority.revokeApprovalGraph(h.db, { preview: p, nativeCapability: {} }), /native-confirmed/);
  h.db.prepare('UPDATE prompts SET review_text = ? WHERE id = ?').run('Changed material review', source);
  assert.throws(() => operation(service(), p), /stale/);
  h.db.prepare('UPDATE prompts SET review_text = NULL WHERE id = ?').run(source);
  for (const mutate of [
    async () => { await child(source); },
    async () => { h.db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run('running', source); },
    async () => { const s = service(); await s.execute(s.prepare({ action: 'enable-policy', project: 'fixture' })); },
    async () => { h.config.mutateConfig(config => { config.projects.fixture.display_name = 'Changed display identity'; }); },
  ]) {
    const current = preview([selected]);
    const s = service(async () => { await mutate(); return true; }); const op = operation(s, current);
    await assert.rejects(s.execute(op), /preview changed/);
    assert.equal(events(source).at(-1).event_type, 'approved');
    assert.equal(h.db.prepare('SELECT 1 FROM native_approval_operations WHERE operation_id = ?').get(op.operationId), undefined);
  }
  h.config.mutateConfig(config => { config.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
});

test('receipt/audit/repark/result are one transaction; replay cannot revoke fresh human approval', async () => {
  const source = add(); await approve([source]); const selected = events(source).at(-1).id;
  const s = service(), op = operation(s, preview([selected])), before = snapshot();
  h.db.exec(`CREATE TRIGGER reject_revocation_result BEFORE INSERT ON native_approval_operations
    WHEN NEW.action = 'revoke' BEGIN SELECT RAISE(ABORT, 'fixture revocation result failure'); END`);
  try { await assert.rejects(s.execute(op), /fixture revocation result failure/); assert.equal(snapshot(), before); }
  finally { h.db.exec('DROP TRIGGER reject_revocation_result'); }
  h.db.function('fixture_config_locked', () => Number(existsSync(join(cfg, 'config.json.lock'))));
  h.db.exec(`CREATE TRIGGER require_config_lock BEFORE INSERT ON native_approval_operations
    BEGIN SELECT CASE WHEN fixture_config_locked() = 0 THEN RAISE(ABORT, 'config snapshot was unlocked') END; END`);
  let result;
  try { result = await s.execute(op); }
  finally { h.db.exec('DROP TRIGGER require_config_lock'); }
  assert.equal(existsSync(join(cfg, 'config.json.lock')), false);
  const count = events(source).length;
  assert.deepEqual(await service(async () => assert.fail('no new dialog on committed replay')).execute(op), result);
  assert.equal(events(source).length, count);
  await approve([source]); const currentReceipt = events(source).at(-1);
  assert.deepEqual(await s.execute(op), result); assert.deepEqual(events(source).at(-1), currentReceipt);
  assert.equal(authority.resolveDispatchApproval(row(source), { db: h.db }).authority, 'human_approved');
  await assert.rejects(s.execute({ ...op, subject: { ...op.subject, receiptIds: [] } }), /subject mismatch/);
});

test('historical selection does not revoke independent approval; relabel carry remains in the selected graph', async () => {
  const source = add(); await approve([source]); const first = events(source).at(-1).id;
  h.db.transaction(() => authority.relabelPromptInTransaction(h.db, row(source), { newLabel: `${row(source).prompt_number}a` })).immediate();
  const carried = events(source).at(-1).id;
  const p = preview([first]); assert.ok(p.graph.some(r => r.id === carried)); assert.equal(p.rows[0].active, true);
  h.db.prepare('UPDATE prompts SET content = ?, status = ? WHERE id = ?').run(`${row(source).content}\nNew subject.`, 'pending_approval', source);
  await approve([source]); const independent = events(source).at(-1).id;
  const history = preview([first]); assert.equal(history.rows[0].active, false);
  const s = service(); const result = await s.execute(operation(s, history)); assert.deepEqual(result.reparks, []);
  assert.equal(events(source).at(-1).id, independent);
});

test('real coordinator authority and delegated retry are both invalidated by selected plan revocation', async () => {
  const created = h.queue.createCoordinatorWithSubtasks({ project: 'fixture', projectPath: root, title: 'Revocation coordinator',
    shared_context: 'Exact context', subtasks: [{ title: 'Exact child', prompt: 'Exact child body', phase: 1 }] });
  const staged = h.queue.stageCoordinatorApproval(created.coordinatorId); await approve([staged.rowId]);
  h.queue.configurePromptNumberAssignments({ localNodeId: 'fixture-node', authorityNodeId: 'fixture-node', authorityReady: true,
    inspectAuthorityEvidence: async () => ({ ok: true, refresh: { ok: true, refreshed: false, reason: 'disposable-fixture', projectRoot: root }, repo: { logNums: [], gitNums: [] } }) });
  h.queue.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'Disposable fixture has no Git worktree' }));
  const gate = await h.invoke('post /coordinators/:id/approve-gate1', { params: { id: created.coordinatorId } });
  assert.equal(gate.status, 200, JSON.stringify(gate.body)); const delegated = gate.body.queueEntryIds[0];
  const p = preview([events(staged.rowId).at(-1).id]); assert.ok(p.rows.some(r => r.id === delegated));
  const s = service(); await s.execute(operation(s, p));
  assert.equal(h.queue.validateCoordinatorApproval(created.coordinatorId).allowed, false);
  assert.equal(h.queue.claimPromptForRunner(delegated).ok, false);
});

test('policy approval audit remains policy-only and native revocation blocks automatic reminting', async () => {
  const s = service(); await s.execute(s.prepare({ action: 'enable-policy', project: 'fixture' }));
  const id = add(); const accepted = await h.invoke('post /queue/:project/:id/approve', { params: { project: 'fixture', id } });
  assert.equal(accepted.status, 200); const receipt = events(id).at(-1); assert.equal(receipt.event_type, 'auto_approved_by_policy');
  const p = preview([receipt.id]); await s.execute(operation(s, p));
  assert.equal(h.queue.claimPromptForRunner(id).ok, false);
  const audit = h.db.prepare('SELECT detail FROM queue_dispatch_approval_audit WHERE queue_row_id = ? ORDER BY id').all(id).map(r => JSON.parse(r.detail));
  assert.equal(audit[0].classification, 'policy_auto_approved'); assert.equal(audit[0].verifiedSurface, null);
  const revoked = audit.find(r => r.receiptEvent === 'revoked');
  assert.equal(revoked.operationId.length > 0, true); assert.equal(revoked.verifiedSurface, 'native');
  assert.deepEqual(revoked.bootCdpState, { active: false, port: null }); assert.equal(revoked.currentPolicy, true);
  assert.equal(revoked.revocationLineage.previewDigest, p.digest); assert.equal(revoked.result, 'evidence-appended');
  assert.doesNotMatch(JSON.stringify(audit), /"(?:response|affirmative|secret|capability|confirmed)"/);
  const before = snapshot(); const refused = await h.invoke('post /queue/:project/approval-revocation', { params: { project: 'fixture' } });
  assert.equal(refused.status, 403); assert.equal(snapshot(), before);
  assert.equal(h.queue.setWaitingPreApproval(id, false).code, 'native_confirmation_required');
  h.config.mutateConfig(config => { config.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
});

test('main controller binds revocation digest, defaults Cancel and exposes only refresh', async () => {
  const id = add(); await approve([id]); const p = preview([events(id).at(-1).id]);
  const frame = { url: 'http://127.0.0.1:4853/' }, contents = { isDestroyed: () => false, mainFrame: frame };
  const window = { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, webContents: contents };
  let modal;
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853', bootCdpState: { active: false },
    createService: confirmNative => service(confirmNative), showMessageBox: async (_window, options) => { modal = options; return { response: 1 }; } });
  const request = { action: 'revoke', project: 'fixture', receiptIds: p.receiptIds, previewDigest: p.digest };
  const event = { sender: contents, senderFrame: frame };
  const response = await controller.request(event, request); assert.deepEqual(response, { refresh: true });
  assert.equal(modal.defaultId, 0); assert.equal(modal.cancelId, 0); assert.match(modal.detail, new RegExp(p.digest));
  assert.equal(events(id).at(-1).event_type, 'revoked');
  assert.throws(() => controller.request(event, { ...request, affirmative: true }), /Only approval identities/);
  assert.equal(nativeApprovalDialogOptions(p).buttons[1], 'Revoke displayed authority');
});

test('static UI review: safe text nodes, explicit preview, separate native confirmation, no weak fallback', () => {
  const ui = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const fn = extractFunction(ui, 'pipelineApprovalEvidence');
  assert.doesNotMatch(fn, /innerHTML|affirmative|approved:\s*true/);
  assert.match(fn, /previewDigest: graph.digest/); assert.match(fn, /action: 'revoke'/);
  assert.match(fn, /Already running — keeps its status/); assert.match(fn, /Finished — stays finished; its result is unchanged/);
  assert.match(fn, /only in the Orbit desktop app/);
});
