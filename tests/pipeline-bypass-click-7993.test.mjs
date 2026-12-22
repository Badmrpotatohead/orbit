// Actual button handler -> isolated preload -> desktop authority -> mounted
// dispatch route -> production atomic dequeue. All data is disposable; browser
// activation and child launch are seams, not claims of physical/live testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { parseExpressionAt } from 'acorn';
import { createNativeApprovalController } from '../electron/native-approval-confirmation.js';
import { createWorkspaceDesktopProof, createWorkspaceDesktopProofVerifier } from '../src/workspace-desktop-proof.js';
import { createAuthorityRouteHarness, extractFunction, pipelineSource, dashboardSource } from './helpers/approval-handler-harness.mjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-bypass-7993-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  other: { path: join(root, 'other'), settings: { dispatchWithoutHumanApproval: false } },
} }));
let laneAvailable = true, beforeClaim = null;
const launches = [], operations = [], networkRequests = [];
const proofOptions = { readOwnership: () => ({ nodeId: '11111111-1111-1111-1111-111111111111', accountId: 'fixture' }), readSecret: () => 'fixture-secret' };
const proofRequest = (id, body) => ({ nodeId: proofOptions.readOwnership().nodeId, method: 'POST', path: `/api/queue/${id}/bypass`, body });
const verifyProof = createWorkspaceDesktopProofVerifier(proofOptions);
const authority = await createAuthorityRouteHarness({
  verifyNativeDispatchProof: req => verifyProof(req.headers['x-orbit-native-dispatch-proof'], proofRequest(req.params.id, req.body), 'native-dispatch'),
  getExecutionSlotStatus: () => ({ available: laneAvailable, constraint: 'project',
    project: { available: laneAvailable, occupied: laneAvailable ? 0 : 1, limit: 1, remaining: laneAvailable ? 1 : 0 } }),
  spawnClaudeCode: async (project, source, id, context = {}) => {
    if (beforeClaim) await beforeClaim(id);
    const row = authority.queue.dequeueById(id, { source, bypassPaused: source === 'queue-bypass',
      nativeOperationId: context.nativeOperationId,
      capacityAuthority: { hasCapacity: () => laneAvailable } });
    if (!row) return { launched: false, reason: 'claim_refused' };
    assert.equal(row.project, project);
    launches.push(id);
    return { launched: true };
  },
});
const { createNativeApprovalService, validateNativeBypassOperation } = await import('../src/native-approval-authority.js');
const { resolveDispatchApproval } = await import('../src/dispatch-approval-authority.js');
const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const savedOrbit = globalThis.orbit;
test.after(() => { globalThis.orbit = savedOrbit; authority.db.close(); rmSync(root, { recursive: true, force: true }); });
const row = id => authority.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => authority.db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ?').all(id);
const pauseSnapshot = () => ({ global: authority.queue.getManualQueuePauseState(), project: authority.queue.getQueueProjectPauseState('fixture') });
const bypass = (id, body = {}, scope = null) => authority.invoke('post /api/queue/:id/bypass', { params: { id }, body,
  headers: scope ? { 'x-orbit-native-dispatch-proof': createWorkspaceDesktopProof(proofRequest(id, body), { ...proofOptions, scope }) } : {} });
function pauses({ global = true, user = false, system = false } = {}) {
  laneAvailable = true; beforeClaim = null;
  authority.queue.setManualQueuePauseState(global, { source: 'fixture', mirrorConfig: false });
  authority.queue.setQueueProjectPauseState('fixture', { userPaused: user, systemPaused: system, source: 'fixture' });
}
async function fixture({ approved = true, activated = true, project = 'fixture', onPrepare, dispatchHook, dependency = null } = {}) {
  const ids = Array.from({ length: 3 }, () => authority.queue.enqueue(project,
    '[Fixture] Prompt #NEXT — disposable Bypass\ncomplexity: low\naudit: false\n\nDisposable work.', null, 'pending_approval'));
  if (dependency) authority.db.prepare('UPDATE prompts SET depends_on = ? WHERE id = ?').run(dependency, ids[0]);
  if (approved) await authority.native.execute(authority.native.prepare({ action: 'approve', project, rowIds: ids }));
  const frame = { url: 'http://127.0.0.1:4853/' };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  const event = { sender: contents, senderFrame: frame };
  let dialogs = 0, ipcCalls = 0;
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853',
    createService: confirmNative => {
      const service = createNativeApprovalService({ db: authority.db, configAuthority: authority.config.nativeConfigAuthority, confirmNative,
        dispatchBypass: async ({ project, rowId, operationId }) => {
          const body = { project, nativeOperationId: operationId };
          networkRequests.push({ rowId, body });
          if (dispatchHook) await dispatchHook(rowId, body);
          const response = await bypass(rowId, body, 'native-dispatch');
          if (response.status !== 202) throw new Error(response.body.error || response.body.message);
          return response.body;
        } });
      return { prepare(request) { const operation = service.prepare(request); operations.push(operation); onPrepare?.(operation); return operation; }, execute: service.execute };
    }, showMessageBox: async () => { dialogs++; assert.fail('Bypass must not ask for a second confirmation'); } });
  const activation = { isActive: activated }, exposed = {}, ipcRenderer = new EventEmitter();
  const trustedClicks = [];
  ipcRenderer.sendSync = () => ({ enabled: false });
  ipcRenderer.invoke = (channel, payload) => { ipcCalls++; assert.equal(channel, 'approval:request-native'); return controller.request(event, payload); };
  vm.runInNewContext(preload, { require: name => { assert.equal(name, 'electron'); return { ipcRenderer,
    contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } } }; },
    process: { argv: [], platform: 'win32' }, localStorage: { getItem: () => null }, navigator: { userActivation: activation }, console, queueMicrotask,
    document: { addEventListener: (name, listener, capture) => { assert.ok(['click', 'keydown'].includes(name)); assert.equal(capture, true); if (name === 'click') trustedClicks.push(listener); } } });
  globalThis.orbit = exposed.orbit;
  const items = ids.map(id => ({ queueRowId: id, project, status: row(id).status })), toasts = [];
  const state = { statuses: [{ slug: project, queueBypassAvailable: true }] };
  const source = ['esc', 'escJsAttr'].map(name => {
    const start = dashboardSource.indexOf(`function ${name}(`);
    const node = parseExpressionAt(dashboardSource, start, { ecmaVersion: 'latest' });
    return dashboardSource.slice(start, node.end);
  }).join('\n') + '\n'
    + ['_rpQueueBypassAvailable', '_rpQueueBypassButton', 'rpPipelineBypassPausedQueue'].map(name => extractFunction(pipelineSource, name)).join('\n');
  let refreshes = 0;
  const api = new Function('state', '_rpPipelineData', '_rpSetWaitingPendingInteraction', 'showToast', 'rpPipelineRefresh',
    `${source}\nreturn { click: rpPipelineBypassPausedQueue, button: _rpQueueBypassButton };`)(state, items,
      (id, pending) => { items.find(item => item.queueRowId === id)._pipelineOverlay = { pendingInteraction: pending }; },
      (message, type) => toasts.push({ message, type }), async () => { refreshes++; });
  assert.match(api.button(items[0]), /rpPipelineBypassPausedQueue\('fixture'|'other'/);
  assert.match(api.button(items[0]), /Run only this prompt while the rest of the queue remains paused/);
  const dom = new JSDOM(`<body>${api.button(items[0])}</body>`), button = dom.window.document.querySelector('button');
  const arm = (isTrusted = true, target = button) => { const event = { isTrusted, target, eventPhase: 1 }; trustedClicks.forEach(listener => listener(event)); return event; };
  const click = (selectedProject = project) => { arm(); return api.click(selectedProject, ids[0]); };
  return { ids, items, click, arm, button, toasts, controller, event, window, activation, dialogs: () => dialogs, ipcCalls: () => ipcCalls, refreshes: () => refreshes };
}
function assertIsolated(f, before, count) {
  assert.deepEqual(pauseSnapshot(), before);
  assert.equal(launches.filter(id => id === f.ids[0]).length, count);
  f.ids.slice(1).forEach(id => { assert.equal(launches.includes(id), false); assert.equal(row(id).status, f.items.find(item => item.queueRowId === id).status); });
  assert.equal(f.dialogs(), 0);
}
for (const approved of [true, false]) for (const scope of ['global', 'project']) {
  test(`one click ${approved ? 'bypasses approved' : 'approves and bypasses'} row under ${scope} pause`, async () => {
    pauses({ global: scope === 'global', user: scope === 'project' });
    const f = await fixture({ approved }), before = pauseSnapshot();
    await f.click(); assertIsolated(f, before, 1);
    assert.equal(row(f.ids[0]).status, 'launching'); assert.equal(f.refreshes(), 1);
    assert.equal(f.toasts[0].type, 'success'); assert.equal(receipts(f.ids[0]).length, 1);
    assert.equal(resolveDispatchApproval(row(f.ids[0]), { db: authority.db }).authority, 'human_approved');
    const call = networkRequests.at(-1);
    assert.equal((await bypass(f.ids[0], call.body, 'native-dispatch')).status, 403);
    assert.match((await bypass(f.ids[0], call.body, 'native-dispatch')).body.error, /consumed/);
  });
}
test('system pause and absent user pause refuse with truthful feedback', async () => {
  for (const approved of [true, false]) for (const settings of [{ global: true, system: true }, { global: false }]) {
    pauses(settings); const f = await fixture({ approved }), before = pauseSnapshot(); await f.click();
    assertIsolated(f, before, 0); assert.equal(f.toasts[0].type, 'error');
    assert.match(f.toasts[0].message, settings.system ? /system safety pause/ : /manually or user paused/);
    if (!approved) assert.equal(receipts(f.ids[0]).length, 0);
  }
});
test('unresolved dependencies and waiting/review states retain their launch restrictions', async () => {
  for (const approved of [true, false]) {
    pauses(); const f = await fixture({ approved, dependency: '#99999' }), before = pauseSnapshot();
    await f.click(); assertIsolated(f, before, 0);
    assert.equal(f.toasts[0].type, 'error'); assert.match(f.toasts[0].message, /dependencies/);
  }
  for (const status of ['waiting', 'pending_review']) {
    pauses(); const f = await fixture({ approved: false }), before = pauseSnapshot();
    authority.db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, f.ids[0]);
    await f.click(); assertIsolated(f, before, 0);
    assert.equal(f.toasts[0].type, 'error'); assert.match(f.toasts[0].message, /launchable/);
    assert.equal(row(f.ids[0]).status, status); assert.equal(receipts(f.ids[0]).length, 0);
  }
});
test('normal dispatch remains paused and claim-hook rollback does not consume desktop authority', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot();
  assert.equal(authority.queue.dequeueById(f.ids[1], { source: 'queue' }), null);
  let hookAttempts = 0;
  beforeClaim = id => {
    const operationId = networkRequests.at(-1).body.nativeOperationId;
    const rejected = authority.queue.dequeueById(id, { source: 'queue-bypass', bypassPaused: true, nativeOperationId: operationId,
      isolationClaimHook: () => { hookAttempts++; throw new Error('disposable ownership failure'); } });
    assert.equal(rejected, null); assert.equal(row(id).status, 'pending');
    assert.equal(validateNativeBypassOperation(authority.db, operationId, row(id)).ok, true);
  };
  await f.click(); assert.equal(hookAttempts, 1); assertIsolated(f, before, 1);
});
test('no lane and capacity lost during preflight never launch or clear pauses', async () => {
  for (const lostAfterRoute of [false, true]) {
    pauses(); const f = await fixture(), before = pauseSnapshot();
    if (lostAfterRoute) beforeClaim = async () => { laneAvailable = false; }; else laneAvailable = false;
    await f.click(); assertIsolated(f, before, 0); assert.equal(f.toasts[0].type, 'error');
    assert.match(f.toasts[0].message, /lane|waiting|capacity/i);
    assert.equal(row(f.ids[0]).status, 'pending');
  }
});
test('content, dependency and review drift are refused both before approval and at atomic claim', async () => {
  for (const field of ['content', 'depends_on', 'review_text']) for (const phase of ['prepare', 'dispatch', 'claim']) {
    pauses();
    const mutate = id => authority.db.prepare(`UPDATE prompts SET ${field} = ? WHERE id = ?`).run(field === 'depends_on' ? '#99999' : 'Changed subject', id);
    const f = await fixture({ onPrepare: phase === 'prepare' ? operation => mutate(operation.subject.rows[0].id) : null,
      dispatchHook: phase === 'dispatch' ? mutate : null });
    if (phase === 'claim') beforeClaim = mutate;
    const before = pauseSnapshot(); await f.click(); assertIsolated(f, before, 0);
    assert.equal(f.toasts[0].type, 'error'); assert.match(f.toasts[0].message, /subject changed|waiting/);
  }
});
test('wrong project, forged renderer truth, multiple rows and ordinary approval operation cannot authorize Bypass', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot();
  await f.click('other'); assert.equal(f.ipcCalls(), 0);
  for (const extra of [{ surface: 'human' }, { operationId: 'invented' }, { hash: 'invented' }, { response: 1 }]) {
    f.arm();
    await assert.rejects(globalThis.orbit.approval.requestNative({ action: 'bypass', project: 'fixture', rowIds: [f.ids[0]], ...extra }), /identities/);
  }
  await assert.rejects(globalThis.orbit.approval.requestNative({ action: 'bypass', project: 'fixture', rowIds: f.ids }), /exact prompt/);
  await assert.rejects(f.controller.request(f.event, { action: 'bypass', project: 'other', rowIds: [f.ids[0]] }), /mismatch/);
  assert.equal((await bypass(f.ids[0], { project: 'other' })).status, 404);
  const operation = authority.native.prepare({ action: 'approve', project: 'fixture', rowIds: [f.ids[0]] });
  await authority.native.execute(operation);
  assert.equal((await bypass(f.ids[0], { project: 'fixture', nativeOperationId: operation.operationId }, 'native-dispatch')).status, 403);
  assertIsolated(f, before, 0);
});
test('programmatic preload calls and HTTP automation cannot borrow prior human approval', async () => {
  pauses(); const f = await fixture({ activated: false }), before = pauseSnapshot();
  await f.click(); assert.equal(f.ipcCalls(), 0); assert.match(f.toasts[0].message, /Click Bypass/);
  for (const body of [{}, { surface: 'dashboard-pipeline', actor: 'operator', humanConfirmed: true }, { nativeOperationId: 'invented' }]) {
    assert.equal((await bypass(f.ids[0], body)).status, 403);
  }
  const denied = authority.queue.claimPromptForRunner(f.ids[0], { source: 'queue-bypass', bypassPaused: true });
  assert.equal(denied.ok, false); assert.match(denied.reason, /automated_approval_not_permitted/);
  assertIsolated(f, before, 0);
});
test('project policy permits only that project automation and keeps policy receipt classification', async () => {
  pauses(); await authority.native.execute(authority.native.prepare({ action: 'enable-policy', project: 'other' }));
  const denied = await fixture({ approved: false });
  assert.equal((await bypass(denied.ids[0])).status, 403);
  const permitted = await fixture({ approved: false, project: 'other' });
  authority.queue.setQueueProjectPauseState('other', { userPaused: true, source: 'fixture' });
  const otherPause = authority.queue.getQueueProjectPauseState('other'), before = pauseSnapshot();
  const result = await bypass(permitted.ids[0], { project: 'other', surface: 'operator' });
  assert.equal(result.status, 202, JSON.stringify(result)); assertIsolated(permitted, before, 1);
  assert.deepEqual(authority.queue.getQueueProjectPauseState('other'), otherPause);
  assert.equal(receipts(permitted.ids[0])[0].event_type, 'auto_approved_by_policy');
  assert.equal(receipts(permitted.ids[0])[0].actor, 'system:project-policy');
});
test('duplicate desktop clicks coalesce; distinct operations both proceed without changing pause', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot();
  const first = f.click(); const second = f.click();
  const distinct = f.controller.request(f.event, { action: 'bypass', project: 'fixture', rowIds: [f.ids[1]] });
  await Promise.all([first, second, distinct]);
  assert.deepEqual(pauseSnapshot(), before);
  for (const id of f.ids.slice(0, 2)) assert.equal(launches.filter(launched => launched === id).length, 1);
  assert.equal(launches.includes(f.ids[2]), false);
  await f.click(); assert.equal(launches.filter(id => id === f.ids[0]).length, 1);
  assert.equal(f.toasts.at(-1).type, 'error');
});
test('generic activation, synthetic clicks, wrong control identities and expired clicks cannot authorize Bypass', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot();
  const request = { action: 'bypass', project: 'fixture', rowIds: [f.ids[0]] };
  for (const arm of [() => {}, () => f.arm(false), () => f.arm(true, { closest: () => null }),
    () => { f.arm(); request.rowIds = [f.ids[1]]; }]) {
    request.rowIds = [f.ids[0]]; arm(); await assert.rejects(globalThis.orbit.approval.requestNative(request), /exact prompt|Unrelated clicks/);
  }
  request.rowIds = [f.ids[0]]; const finishedClick = f.arm(); finishedClick.eventPhase = 0;
  await assert.rejects(globalThis.orbit.approval.requestNative(request), /exact prompt/);
  assert.equal(f.ipcCalls(), 0); assertIsolated(f, before, 0);
});
test('public operation evidence and generic desktop workspace proof cannot dispatch; exact transport proof is one-use', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot(); laneAvailable = false;
  await f.click(); const call = networkRequests.at(-1); laneAvailable = true;
  const evidence = await authority.invoke('get /queue/:project/:id/approval-evidence', { params: { project: 'fixture', id: f.ids[0] } });
  assert.equal(evidence.status, 200);
  assert.equal((await bypass(f.ids[0], call.body)).status, 403);
  assert.equal((await bypass(f.ids[0], call.body, 'workspace-desktop')).status, 403);
  const headers = { 'x-orbit-native-dispatch-proof': createWorkspaceDesktopProof(proofRequest(f.ids[0], call.body), { ...proofOptions, scope: 'native-dispatch' }) };
  assert.equal((await authority.invoke('post /api/queue/:id/bypass', { params: { id: f.ids[1] }, body: call.body, headers })).status, 403);
  // A bad binding did not consume the proof; a valid request can claim once.
  assert.equal((await authority.invoke('post /api/queue/:id/bypass', { params: { id: f.ids[0] }, body: call.body, headers })).status, 202);
  assert.equal((await authority.invoke('post /api/queue/:id/bypass', { params: { id: f.ids[0] }, body: call.body, headers })).status, 403);
  assertIsolated(f, before, 1);
});
test('frame loss and lost IPC settlement never report a confirmed launch', async () => {
  pauses(); const f = await fixture(), before = pauseSnapshot(); f.window.isFocused = () => false;
  await f.click(); assertIsolated(f, before, 0); assert.match(f.toasts[0].message, /focused/);
  globalThis.orbit = { approval: { requestNative: async () => { throw new Error('IPC response lost; refresh to check launch'); } } };
  await f.click(); assert.match(f.toasts.at(-1).message, /response lost/); assert.equal(f.toasts.at(-1).type, 'error');
});
test('repeated mixed-order stress retains one-row launch and pause invariants', async () => {
  const scenarios = ['duplicate', 'system', 'stale', 'automation', 'no-lane', 'approve-and-bypass', 'project'];
  for (let iteration = 0; iteration < 42; iteration++) {
    const scenario = scenarios[(iteration * 5) % scenarios.length];
    pauses({ global: scenario !== 'project', user: scenario === 'project', system: scenario === 'system' });
    const f = await fixture({ approved: scenario !== 'approve-and-bypass', activated: scenario !== 'automation',
      dispatchHook: scenario === 'stale' ? id => authority.db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run('Changed', id) : null });
    if (scenario === 'no-lane') laneAvailable = false;
    const before = pauseSnapshot();
    if (scenario === 'duplicate') await Promise.all(Array.from({ length: 8 }, () => f.click())); else await f.click();
    const expected = ['duplicate', 'approve-and-bypass', 'project'].includes(scenario) ? 1 : 0;
    assertIsolated(f, before, expected); assert.equal(f.toasts.at(-1).type, expected ? 'success' : 'error');
    const operation = operations.at(-1);
    if (expected) assert.equal(validateNativeBypassOperation(authority.db, operation.operationId, row(f.ids[0])).ok, false);
  }
});
