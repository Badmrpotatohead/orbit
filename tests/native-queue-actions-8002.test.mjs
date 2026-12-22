import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createNativeApprovalController } from '../electron/native-approval-confirmation.js';
import { extractFunction, dashboardSource, pipelineSource } from './helpers/approval-handler-harness.mjs';
import { nativeDispatchTransport } from './helpers/native-dispatch-transport.mjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-row-actions-8002-'));
const configDir = join(root, 'config'); mkdirSync(configDir);
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  other: { path: join(root, 'other'), settings: { dispatchWithoutHumanApproval: false } },
} }));
const queue = await import('../src/queue.js');
const { performQueueActions } = await import('../src/queue-native-actions.js');
const authority = await import('../src/dispatch-approval-authority.js');
const config = await import('../src/config.js');
const { createNativeApprovalService, snapshotNativeQueueActions } = await import('../src/native-approval-authority.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');
await queue.initQueue(); const db = queue.getDb();
test.after(async () => {
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  db.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const routes = new Map(), launches = [];
const transport = nativeDispatchTransport({ deliver: req => route('post ' + req.path, req) });
const app = Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map(method => [method,
  (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
mountQueueRoutes({ app, config: config.loadConfig(), requireLocalhost() {}, requireLocalhostOrToken() {},
  requireLocalhostOrTokenOrSivantsJwt() {}, activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {}, spawnClaudeCode(...args) { launches.push(args); }, markDashboardReady() {},
  isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
  parsePromptNumber(content) { return String(content).match(/#(\d+)/)?.[1] || null; },
  shouldEscalateLowPromptReview() { return false; }, verifyNativeDispatchProof: transport.verify,
  getExecutionSlotStatus() { return { available: true, constraint: null,
    project: { available: true, occupied: 0, limit: 3 }, global: { available: true, occupied: 0, limit: 4 } }; },
});
async function route(key, request) {
  let status = 200, body;
  const incoming = { method: key.split(' ')[0].toUpperCase(), path: key.split(' ')[1], headers: {}, body: {}, params: {}, query: {}, ...request };
  if (request.signed) incoming.headers['x-orbit-native-dispatch-proof'] = transport.sign(incoming);
  await routes.get(key)(incoming, {
    status(value) { status = value; return this; }, json(value) { body = value; return this; },
  }); return { status, body };
}
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const target = (id, action = 'clear-dependency', parameters = {}) => ({ action, project: row(id).project, rowId: id, parameters });
const add = (project = 'fixture') => queue.enqueue(project, '[Fixture] Prompt #NEXT — dependency\ncomplexity: low\naudit: false\ndepends_on: #999999\n\nBody.', null, 'pending_approval');
function service(confirmNative = async () => true) {
  return createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative,
    dispatchQueueActions: transport.dispatchQueueActions,
  });
}
async function approved(project = 'fixture') {
  const id = add(project), native = service();
  await native.execute(native.prepare({ action: 'approve', project, rowIds: [id] }));
  db.prepare("UPDATE prompts SET status = 'waiting', depends_on = '999999' WHERE id = ?").run(id);
  // Native approval already bound dependency column when enqueue parsed header.
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  return id;
}
async function act(targets) { const native = service(); return native.execute(native.prepare({ action: 'queue-actions', targets })); }

test('raw HTTP cannot perform any gated row action while project automation is off', async () => {
  const id = add(), before = row(id);
  for (const [key, body] of [['patch /api/queue/:id/clear-dependency', {}], ['post /api/queue/:id/depends-on', { depends_on: null }],
    ['post /api/queue/:id/override-parallel-guard', {}], ['post /queue/:project/:id/force-pending', {}]]) {
    const result = await route(key, { params: { project: 'fixture', id }, body });
    assert.equal(result.status, 403); assert.deepEqual(row(id), before);
  }
});
test('native dependency edit preserves an existing human receipt for the new exact subject', async () => {
  const id = await approved(), oldReceipt = row(id).approval_receipt_id;
  assert.equal((await act([target(id)])).ok, true);
  assert.equal(row(id).status, 'pending'); assert.equal(row(id).depends_on, null);
  assert.notEqual(row(id).approval_receipt_id, oldReceipt);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  const id2 = await approved();
  await act([target(id2, 'depends-on', { depends_on: '#888888' })]);
  assert.equal(row(id2).depends_on, '888888');
  assert.equal(authority.resolveDispatchApproval(row(id2), { db }).authority, 'human_approved');
  assert.equal(row(id2).status, 'waiting');
});
test('unapproved and legacy dependency edits cannot grant initial approval', async () => {
  for (const legacy of [false, true]) {
    const id = add(); db.prepare("UPDATE prompts SET status = 'waiting', pre_approved = ? WHERE id = ?").run(legacy ? 1 : 0, id);
    await act([target(id)]);
    assert.equal(row(id).status, 'pending_approval'); assert.equal(row(id).pre_approved, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts WHERE queue_row_id = ?').get(id).n, 0);
    assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'missing');
  }
});
test('cross-project selection preflights all rows and rolls back all writes on receipt insertion failure', async () => {
  const ids = [await approved(), await approved('other')], before = ids.map(row);
  db.exec("CREATE TRIGGER reject_action_carry BEFORE INSERT ON queue_approval_receipts WHEN json_extract(NEW.approval_context, '$.kind') = 'orbit_native_row_action' BEGIN SELECT RAISE(ABORT, 'injected carry failure'); END");
  try { await assert.rejects(act(ids.map(id => target(id))), /injected carry failure/); }
  finally { db.exec('DROP TRIGGER reject_action_carry'); }
  assert.deepEqual(ids.map(row), before);
  await act(ids.map(id => target(id)));
  for (const id of ids) assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
});
test('wrong signed parameters, stale subjects and direct replay refuse without mutation', async () => {
  const id = await approved(), native = service(), op = native.prepare({ action: 'queue-actions', targets: [target(id)] });
  const before = row(id);
  // Install the authorized operation, with dispatch deliberately held for inspection.
  let dispatch;
  const held = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true,
    dispatchQueueActions: async request => { dispatch = request; return { ok: true }; } });
  await held.execute(op);
  for (const signed of [false, true]) {
    const result = await route('post /api/queue/native-actions', { signed, body: { nativeOperationId: op.operationId,
      targets: [target(id, 'depends-on', { depends_on: null })] } });
    assert.notEqual(result.status, 200); assert.deepEqual(row(id), before);
  }
  const result = await route('post /api/queue/native-actions', { signed: true, body: { nativeOperationId: dispatch.operationId, targets: dispatch.targets } });
  assert.equal(result.status, 200);
  const after = row(id);
  assert.notEqual((await route('post /api/queue/native-actions', { signed: true, body: { nativeOperationId: dispatch.operationId, targets: dispatch.targets } })).status, 200);
  assert.deepEqual(row(id), after);
});
test('snapshot ignores harmless diagnostics but rejects changed content or guard facts', async () => {
  const id = await approved(), targets = [target(id)], before = snapshotNativeQueueActions(db, targets);
  const meta = JSON.parse(row(id).metadata || '{}'); meta.lastLogTail = 'harmless';
  db.prepare('UPDATE prompts SET metadata = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(meta), 'diagnostic', id);
  assert.deepEqual(snapshotNativeQueueActions(db, targets), before);
  meta.preLaunchHold = { reason: 'parallel_overlap' };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(meta), id);
  assert.notDeepEqual(snapshotNativeQueueActions(db, targets), before);
});
test('parallel override remains one shot and cannot initially approve a row', async () => {
  for (const hasApproval of [true, false]) {
    const id = hasApproval ? await approved() : add();
    const meta = JSON.parse(row(id).metadata || '{}'); meta.preLaunchHold = { reason: 'parallel_overlap', message: 'fixture overlap' };
    db.prepare("UPDATE prompts SET status = 'waiting', metadata = ? WHERE id = ?").run(JSON.stringify(meta), id);
    if (!hasApproval) await assert.rejects(act([target(id, 'override-parallel-guard')]), /Approve/);
    else {
      await act([target(id, 'override-parallel-guard')]);
      assert.equal(JSON.parse(row(id).metadata).parallelGuardOverride.oneShot, true);
      assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
      await assert.rejects(act([target(id, 'override-parallel-guard')]), /not held/);
    }
  }
});
test('fifty concurrent deliveries of one native operation commit one dependency receipt', async () => {
  const id = await approved(), native = service(), op = native.prepare({ action: 'queue-actions', targets: [target(id)] });
  const count = db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts WHERE queue_row_id = ?').get(id).n;
  const results = await Promise.all(Array.from({ length: 50 }, () => native.execute(op)));
  assert.ok(results.every(result => result.ok));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts WHERE queue_row_id = ?').get(id).n, count + 1);
});

test('native edit preserves policy classification and disabling the project toggle invalidates it', async () => {
  const policyNative = service(); await policyNative.execute(policyNative.prepare({ action: 'enable-policy', project: 'fixture' }));
  try {
    const id = add();
    assert.equal(authority.approveQueueRow(db, { rowId: id, actor: 'automation', surface: 'policy_claim' }).ok, true);
    db.prepare("UPDATE prompts SET status = 'waiting' WHERE id = ?").run(id);
    await act([target(id)]);
    assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'policy_auto_approved');
    config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; });
    assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'invalid');
  } finally { config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; }); }
});
test('raw policy cannot renew changed human work; material mutation is rolled back', async () => {
  const id = await approved(), before = row(id);
  const policyNative = service(); await policyNative.execute(policyNative.prepare({ action: 'enable-policy', project: 'fixture' }));
  try {
    const result = await route('patch /api/queue/:id/clear-dependency', { params: { id }, body: {} });
    assert.notEqual(result.status, 200);
    assert.match(result.body.error, /policy_cannot_approve_unverified_or_changed_work/);
    assert.deepEqual(row(id), before);
  } finally { config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; }); }
});
test('revocation follows source receipt through repeated native dependency renewals', async () => {
  const id = await approved(), source = row(id).approval_receipt_id;
  await act([target(id, 'depends-on', { depends_on: '888888' })]);
  await act([target(id)]);
  const preview = authority.previewApprovalRevocation(db, { project: 'fixture', receiptIds: [source] });
  const native = service();
  assert.equal((await native.execute(native.prepare({ action: 'revoke', project: 'fixture', receiptIds: [source], previewDigest: preview.digest }))).ok, true);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'invalid');
  await act([target(id, 'depends-on', { depends_on: '777777' })]);
  assert.equal(row(id).pre_approved, 0);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'invalid');
});
test('delegated Coordinator child carries its approved source scope and still honors parent revocation', async () => {
  const body = 'depends_on: #999999\n\nImplement module A only.';
  const parent = queue.enqueue('fixture', '[Orbit] Prompt #NEXT — coordinator parent\ncoordinator: true\ncomplexity: high\n\n## Phase 1:\n**Subtask 1 — Build A**\n' + body, null, 'pending_approval');
  const native = service();
  await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [parent] }));
  const child = queue.enqueue('fixture', '[Orbit] Prompt #NEXT — child A\ncomplexity: high\n' + body, null, 'pending');
  assert.equal(authority.issueDelegatedChildReceipt(db, { parentRow: row(parent), childRow: row(child) }).ok, true);
  db.prepare("UPDATE prompts SET status = 'waiting' WHERE id = ?").run(child);
  await act([target(child)]);
  assert.equal(authority.resolveDispatchApproval(row(child), { db }).authority, 'human_approved');
  assert.equal(authority.revokeQueueApproval(db, { rowId: parent, actor: 'operator', surface: 'dashboard', allowedStatuses: ['pending'] }).ok, true);
  assert.equal(authority.resolveDispatchApproval(row(child), { db }).authority, 'invalid');
});

function clickHarness(targets, { activated = true, ipc, dispatchMove } = {}) {
  const frame = { url: 'http://127.0.0.1:4853/' }, contents = { mainFrame: null, isDestroyed: () => false }; contents.mainFrame = frame;
  const window = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853',
    createService: confirmNative => createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative,
      dispatchQueueActions: transport.dispatchQueueActions,
      dispatchMove,
    }), showMessageBox() { assert.fail('Row actions must not open another confirmation'); },
  });
  const exposed = {}, listeners = new Map(), ipcRenderer = new EventEmitter();
  ipcRenderer.sendSync = () => ({ enabled: false });
  ipcRenderer.invoke = ipc || ((channel, request) => { assert.equal(channel, 'approval:request-native'); return controller.request({ sender: contents, senderFrame: frame }, request); });
  const control = { disabled: false, attrs: { 'data-orbit-native-action': 'queue-actions', 'data-orbit-native-targets': JSON.stringify(targets) },
    getAttribute(key) { return this.attrs[key] ?? null; } };
  const document = { addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); }, getElementById: () => null };
  const activation = { isActive: activated };
  vm.runInNewContext(readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return { ipcRenderer, contextBridge: { exposeInMainWorld(name, value) { exposed[name] = value; } } }; },
    process: { argv: [], platform: 'win32' }, localStorage: { getItem: () => null }, navigator: { userActivation: activation }, document, console,
  });
  const capture = (trusted = true, type = 'click') => {
    const event = { type, key: type === 'keydown' ? 'Enter' : '', isTrusted: trusted, eventPhase: 1, target: { closest: selector => selector.includes('queue-actions') ? control : null } };
    for (const fn of listeners.get(type) || []) fn(event);
    return event;
  };
  return { bridge: exposed.orbit, capture, control, activation, document };
}

test('move click binds exact row and node in isolated preload before main creates human authority', async () => {
  const id = add(), intent = { action: 'approve-move', project: 'fixture', rowIds: [id], targetNodeId: 'other-node' };
  let moves = 0;
  const h = clickHarness([], { dispatchMove: async identities => {
    assert.equal(identities.targetNodeId, 'other-node'); assert.equal(identities.rowId, id);
    assert.equal(row(id).status, 'pending_approval'); moves++;
    return { ok: true, state: 'queued' };
  } });
  h.control.attrs = { 'data-orbit-native-action': 'approve-move', 'data-orbit-project': 'fixture',
    'data-orbit-row-id': String(id), 'data-orbit-target-node-id': 'other-node' };
  const before = row(id);
  await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
  h.capture(false); await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
  h.capture(); await assert.rejects(h.bridge.approval.requestNative({ ...intent, targetNodeId: 'wrong-node' }), /Unrelated clicks/);
  assert.deepEqual(row(id), before); assert.equal(moves, 0);
  const event = h.capture(), pending = h.bridge.approval.requestNative(intent); event.eventPhase = 0;
  assert.equal((await pending).ok, true); assert.equal(moves, 1);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
});
test('actual pipeline Remove click traverses isolated preload and main to atomic route with no dialog', async () => {
  const id = await approved(), h = clickHarness([target(id)]), toasts = [], refreshed = [];
  const context = vm.createContext({ orbit: h.bridge, console, showToast: (...args) => toasts.push(args), userSafeErrorMessage: e => e.message,
    _rpSetWaitingPendingInteraction() {}, _rpReleaseClearDependencyFocus() {}, rpPipelineRefresh: async () => refreshed.push(row(id)) });
  vm.runInContext(extractFunction(dashboardSource, 'orbitQueueAction') + '\n' + extractFunction(pipelineSource, 'rpPipelineClearDependency'), context);
  const event = h.capture(), completion = context.rpPipelineClearDependency('fixture', id); event.eventPhase = 0;
  await completion;
  assert.equal(row(id).depends_on, null); assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  assert.equal(refreshed.length, 1); assert.equal(toasts[0][0], 'Dependency removed.');
});
test('preload refuses automation, unrelated clicks, changed params, consumed clicks and async re-use', async () => {
  const id = await approved(), intent = { action: 'queue-actions', targets: [target(id)] }, h = clickHarness(intent.targets);
  const before = row(id);
  await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
  h.capture(false); await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
  h.capture(); await assert.rejects(h.bridge.approval.requestNative({ action: 'queue-actions', targets: [target(id, 'depends-on', { depends_on: null })] }), /exact action/);
  const event = h.capture(); event.eventPhase = 0; await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
  h.capture(); h.activation.isActive = false; await assert.rejects(h.bridge.approval.requestNative(intent), /Automated approval/);
  assert.deepEqual(row(id), before);
  h.activation.isActive = true; h.capture(); await h.bridge.approval.requestNative(intent);
  await assert.rejects(h.bridge.approval.requestNative(intent), /exact action/);
});
test('renderer inventory binds every row action and the cross-project release modal before async execution', () => {
  for (const fn of ['rpPipelineSaveDependsOn', 'rpPipelineOverrideParallelGuard', 'rpPipelineClearDependency']) {
    const text = extractFunction(pipelineSource, fn); assert.match(text, /orbitQueueAction/); assert.doesNotMatch(text, /await (?:fetch|_rpFetchWithOptimisticTimeout)/);
  }
  for (const fn of ['rpClearDependencyFromChainMenu', 'rpForceWaitingToPending', 'pdQueueRepointDependency']) assert.match(extractFunction(dashboardSource, fn), /orbitQueueAction/);
  assert.match(extractFunction(dashboardSource, 'needsYouResolveFailedDependency'), /nativeTargets: releasing \? targets.map/);
  assert.match(extractFunction(dashboardSource, '_needsYouConfirmedOperatorAction'), /orbitBindQueueAction\(modal.confirmBtn, nativeTargets\)/);
  assert.match(extractFunction(dashboardSource, 'pdQueueRepointDependency'), /orbitBindQueueAction\(modal.confirmBtn/);
  assert.doesNotMatch(extractFunction(pipelineSource, 'rpPipelineOverrideParallelGuard'), /confirm\(/);
});
test('actual Gate 1 button templates grant only Start, never Save Changes', () => {
  const save = pipelineSource.match(/<button[^>]*id="gate1-save-\$\{coordId\}"[^>]*>[\s\S]*?<\/button>/)[0];
  const approve = pipelineSource.match(/<button[^>]*id="gate1-approve-\$\{coordId\}"[^>]*>[\s\S]*?<\/button>/)[0];
  const html = new Function('coordId', 'return `' + save + approve + '`;')(42);
  const document = new JSDOM(html).window.document;
  assert.equal(document.querySelector('#gate1-save-42').hasAttribute('data-orbit-native-action'), false);
  const control = document.querySelector('#gate1-approve-42');
  assert.equal(control.getAttribute('data-orbit-native-action'), 'prepared-approval');
  assert.equal(control.getAttribute('data-orbit-native-kind'), 'coordinator');
  assert.equal(control.getAttribute('data-orbit-native-id'), '42');
});
test('self, circular and unknown-project dependency edits refuse atomically on native and raw policy paths', async () => {
  const id = add(), other = add();
  db.prepare("UPDATE prompts SET prompt_number = ? WHERE id = ?").run('800101', id);
  db.prepare("UPDATE prompts SET prompt_number = ? WHERE id = ?").run('800102', other);
  db.prepare("UPDATE prompts SET depends_on = ?, content = ? WHERE id = ?").run(String(row(id).prompt_number), 'depends_on: #' + row(id).prompt_number, other);
  for (const dependency of [String(row(id).prompt_number), String(row(other).prompt_number), 'unknown#123']) {
    const before = row(id);
    await assert.rejects(act([target(id, 'depends-on', { depends_on: dependency })]), /Circular|Unknown/);
    assert.deepEqual(row(id), before);
    const native = service(); await native.execute(native.prepare({ action: 'enable-policy', project: 'fixture' }));
    try {
      const result = await route('post /api/queue/:id/depends-on', { params: { id }, body: { depends_on: dependency } });
      assert.notEqual(result.status, 200); assert.match(result.body.error, /Circular|Unknown/); assert.deepEqual(row(id), before);
    } finally { config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; }); }
  }
});
test('fallback receipt survives dependency edit within its provider but refuses later provider substitution', async () => {
  const parent = add();
  db.prepare("UPDATE prompts SET model = 'gpt-6-sol' WHERE id = ?").run(parent);
  const native = service(); await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [parent] }));
  const child = add();
  db.prepare("UPDATE prompts SET content = ?, status = 'pending', model = 'gpt-6-sol', is_fallback = 1, fallback_from = ? WHERE id = ?").run(row(parent).content, parent, child);
  assert.equal(authority.issueDelegatedChildReceipt(db, { parentRow: row(parent), childRow: row(child) }).ok, true);
  db.prepare("UPDATE prompts SET status = 'waiting' WHERE id = ?").run(child);
  await act([target(child)]);
  assert.equal(authority.resolveDispatchApproval(row(child), { db }).authority, 'human_approved');
  db.prepare("UPDATE prompts SET model = 'grok-4' WHERE id = ?").run(child);
  assert.equal(authority.resolveDispatchApproval(row(child), { db }).authority, 'invalid');
});
test('consumption is rechecked after async inspection even when action would leave subject unchanged', async () => {
  const id = await approved();
  const targets = [target(id, 'force-pending', { force: true })];
  const native = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true, dispatchQueueActions: async () => ({ ok: true }) });
  const op = native.prepare({ action: 'queue-actions', targets }); await native.execute(op);
  const before = row(id);
  await assert.rejects(performQueueActions({ db, targets, nativeOperationId: op.operationId,
    classifyForcePending: async () => db.prepare('UPDATE native_approval_operations SET result_json = ? WHERE operation_id = ?')
      .run(JSON.stringify({ authorized: true, consumed: true }), op.operationId),
    resolveDependencies: () => ({ ready: true }),
  }), /consumed/);
  assert.deepEqual(row(id), before);
});
test('retrying dependency clear preserves retry status and valid receipt and requests only its selected row', async () => {
  const id = await approved(); db.prepare("UPDATE prompts SET status = 'retrying' WHERE id = ?").run(id);
  const count = launches.length;
  await act([target(id)]);
  assert.equal(row(id).status, 'retrying');
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  assert.deepEqual(launches.slice(count), [['fixture', 'queue', id]]);
});
test('unchanged raw policy override works and force-pending retains dependency guard', async () => {
  const native = service(); await native.execute(native.prepare({ action: 'enable-policy', project: 'fixture' }));
  try {
    const id = add(); authority.approveQueueRow(db, { rowId: id, actor: 'automation', surface: 'policy_claim' });
    const meta = JSON.parse(row(id).metadata || '{}'); meta.preLaunchHold = { reason: 'parallel_overlap' };
    db.prepare("UPDATE prompts SET status = 'waiting', metadata = ? WHERE id = ?").run(JSON.stringify(meta), id);
    assert.equal((await route('post /api/queue/:id/override-parallel-guard', { params: { id } })).status, 200);
    assert.equal(row(id).status, 'pending'); assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'policy_auto_approved');
  } finally { config.mutateConfig(cfg => { cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false; }); }
  const id = await approved(), before = row(id);
  await assert.rejects(act([target(id, 'force-pending', { force: false })]), /unmet dependencies/);
  assert.deepEqual(row(id), before);
  await act([target(id, 'force-pending', { force: true })]);
  assert.equal(row(id).status, 'pending');
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
});
test('row actions preserve manual pause; ordinary claim still refuses after dependency release', async () => {
  const id = await approved(); queue.setManualQueuePauseStateWithDb(db, true, { source: 'fixture' });
  try {
    await act([target(id)]);
    assert.equal(queue.getManualQueuePauseStateWithDb(db).paused, true);
    assert.equal(queue.claimPromptForRunner(id, { source: 'queue' }).ok, false);
    assert.equal(row(id).status, 'pending');
  } finally { queue.setManualQueuePauseStateWithDb(db, false, { source: 'fixture' }); }
});
test('Needs You release captures its entire cross-project selection in one native request before awaiting', async () => {
  const ids = [await approved(), await approved('other')], targets = ids.map(id => ({ project: row(id).project, queueRowId: id }));
  const h = clickHarness(ids.map(id => target(id))), requests = [];
  const bridge = { approval: { requestNative(request) { requests.push(JSON.parse(JSON.stringify(request))); return h.bridge.approval.requestNative(request); } } };
  let selected;
  const context = vm.createContext({ orbit: bridge, _needsYouConfirmedOperatorAction: options => { selected = options; return options; }, showToast() {} });
  vm.runInContext(extractFunction(dashboardSource, 'orbitQueueAction') + '\n' + extractFunction(dashboardSource, 'needsYouResolveFailedDependency'), context);
  context.needsYouResolveFailedDependency({ title: 'Chain', reason: 'blocked', project: 'fixture' }, { dependentTargets: targets }, 'release');
  assert.deepEqual(JSON.parse(JSON.stringify(selected.nativeTargets)), ids.map(id => target(id)));
  const event = h.capture(), pending = selected.onConfirm(); event.eventPhase = 0;
  assert.equal(requests.length, 1); assert.equal(requests[0].targets.length, 2);
  await pending;
  for (const id of ids) { assert.equal(row(id).depends_on, null); assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved'); }
});
