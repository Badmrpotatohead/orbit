// Desktop approval click flow with real disposable authority/SQLite/config.
// This suite makes NO physical human-presence or Electron/CDP certification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createNativeApprovalController, nativeApprovalDialogOptions } from '../electron/native-approval-confirmation.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-native-main-flow-'));
const configDir = join(root, 'config');
mkdirSync(configDir);
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, display_name: 'Disposable Fixture', settings: { dispatchWithoutHumanApproval: false } },
  other: { path: join(root, 'other'), settings: { dispatchWithoutHumanApproval: false } },
} }));
const queue = await import('../src/queue.js');
const config = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
await queue.initQueue();
const db = queue.getDb();
test.after(async () => {
  db.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});
const add = title => queue.enqueue('fixture', `[Fixture] Prompt #NEXT — ${title}\ncomplexity: low\n\nDisposable body.`, null, 'pending_approval');
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ?').all(id);
function harness(modal = async () => ({ response: 1 }), active = false, options = {}) {
  const frame = { url: 'http://127.0.0.1:4853/?_t=fixture' };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  const event = { sender: contents, senderFrame: frame };
  const dialogs = [], operations = [];
  let nativeService;
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853',
    bootCdpState: { active }, createService: confirmNative => {
      nativeService = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative, ...options });
      return { prepare(request) { const op = nativeService.prepare(request); operations.push(op); return op; }, execute: nativeService.execute };
    }, showMessageBox: async (parent, options) => { assert.equal(parent, window); dialogs.push(options); return modal(options); },
  });
  return { controller, event, window, frame, dialogs, operations, service: () => nativeService };
}
const request = ids => ({ action: 'approve', project: 'fixture', rowIds: ids });

test('main move action preserves target identity, holds local execution, and returns only settlement', async () => {
  const id = add('native move');
  const h = harness(undefined, false, { dispatchMove: async identities => {
    assert.deepEqual(identities, { project: 'fixture', rowId: id, targetNodeId: 'other-node' });
    assert.equal(row(id).status, 'pending_approval');
    assert.equal(queue.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
    assert.equal(queue.claimPromptForRunner(id).ok, false);
    return { ok: true, state: 'queued', receipt: 'never-cross-ipc' };
  } });
  const result = await h.controller.request(h.event, { action: 'approve-move', project: 'fixture', rowIds: [id], targetNodeId: 'other-node' });
  assert.deepEqual(result, { refresh: true, ok: true, state: 'queued', error: null });
  assert.equal(h.dialogs.length, 0); assert.equal(receipts(id).length, 1);
  assert.throws(() => h.controller.request(h.event, { action: 'approve-move', project: 'fixture', rowIds: [id], targetNodeId: 'other-node', approvedBy: 'operator' }), /identities/);
});

test('rejects foreign contents, subframes, wrong origin/path, invisible and unfocused windows before authority access', () => {
  for (const change of [
    h => { h.event.sender = {}; }, h => { h.event.senderFrame = { ...h.frame }; },
    h => { h.frame.url = 'http://127.0.0.1:4853.evil.test/'; },
    h => { h.frame.url = 'http://127.0.0.1:4853/boards/1/page'; },
    h => { h.window.isFocused = () => false; }, h => { h.window.isVisible = () => false; },
    h => { h.window.isDestroyed = () => true; }, h => { h.event.senderFrame = null; },
  ]) {
    const h = harness(); change(h);
    assert.throws(() => h.controller.request(h.event, request([1])), /native|sender|frame|desktop/i);
    assert.equal(h.operations.length, 0); assert.equal(h.dialogs.length, 0);
  }
});

test('renderer cannot supply title, risk, hash, capability, modal result or operation identity', () => {
  const h = harness();
  for (const key of ['title', 'risk', 'hash', 'capability', 'response', 'operationId']) {
    assert.throws(() => h.controller.request(h.event, { ...request([1]), [key]: 'forged' }), /identities/);
  }
  for (const ids of [[], [1, 1], [-1], ['1'], [1.1]]) assert.throws(() => h.controller.request(h.event, request(ids)), /identities/);
  assert.equal(h.operations.length, 0);
});

for (const active of [false, true, null]) {
  test(`approval click commits its exact batch without a dialog, CDP=${active}`, async () => {
    const ids = [add('first'), add('second')], h = harness(() => assert.fail('approval must not open a dialog'), active);
    assert.deepEqual(await h.controller.request(h.event, request(ids)), { refresh: true, approved: true, project: 'fixture', rowIds: ids, dispatch: null });
    assert.equal(h.dialogs.length, 0);
    assert.deepEqual(h.operations[0].subject.rows.map(r => r.id), ids);
    for (const id of ids) {
      assert.equal(row(id).status, 'pending'); assert.equal(receipts(id).length, 1);
      assert.equal(JSON.parse(receipts(id)[0].approval_context).kind, 'desktop_approval');
    }
  });
  test(`invalid security batch fails before any approval, CDP=${active}`, async () => {
    const id = add('security'), sibling = add('ordinary'), h = harness(undefined, active);
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ security: { risk: 'material' } }), id);
    await assert.rejects(h.controller.request(h.event, request([sibling, id])), /one security preview/);
    for (const member of [sibling, id]) assert.equal(receipts(member).length, 0);
    assert.equal(h.dialogs.length, 0);
  });
}

test('duplicate pending requests coalesce and distinct clicks both commit', async () => {
  const id = add('duplicate'), extra = add('extra'), h = harness();
  const first = h.controller.request(h.event, request([id]));
  for (let i = 0; i < 50; i++) assert.equal(h.controller.request(h.event, request([id])), first);
  assert.equal((await h.controller.request(h.event, request([extra]))).approved, true);
  await first;
  assert.equal(receipts(id).length, 1);
  assert.equal(receipts(extra).length, 1); assert.equal(h.dialogs.length, 0);
});

test('a frame change before authority access refuses the click', async () => {
  const id = add('navigation'), h = harness(), before = row(id);
  const pending = h.controller.request(h.event, request([id]));
  h.window.webContents.mainFrame = { url: h.frame.url };
  await assert.rejects(pending, /main frame/);
  assert.deepEqual(row(id), before); assert.equal(receipts(id).length, 0);
});

test('authority service still rejects changed content, dependencies, review and risk atomically', async () => {
  for (const [field, value] of [['content', 'changed'], ['depends_on', '#999'], ['review_text', 'changed review'], ['metadata', '{"security":{"risk":"changed"}}']]) {
    const ids = [add('unchanged'), add('changed')], before = row(ids[0]);
    const service = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority,
      confirmNative: async () => { db.prepare(`UPDATE prompts SET ${field} = ? WHERE id = ?`).run(value, ids[1]); return true; } });
    await assert.rejects(service.execute(service.prepare(request(ids))), /subject changed|one security preview/);
    assert.deepEqual(row(ids[0]), before); ids.forEach(id => assert.equal(receipts(id).length, 0));
  }
});

test('lost IPC response cannot duplicate authority or reuse an operation for another subject', async () => {
  const id = add('lost response'), h = harness();
  await h.controller.request(h.event, request([id]));
  const operation = h.operations[0], native = h.service();
  const result = await native.execute(operation);
  assert.deepEqual(await native.execute(operation), result);
  assert.equal(receipts(id).length, 1); assert.equal(h.dialogs.length, 0);
  const other = add('cannot reuse result');
  await assert.rejects(native.execute(native.prepare({ ...request([other]), operationId: operation.operationId })), /another subject/);
  assert.equal(receipts(other).length, 0);
});

test('policy opt-in is separate, one-project and cancel-default; ordinary config writes remain refused', async () => {
  assert.throws(() => config.mutateConfig(cfg => { cfg.projects.other.settings.dispatchWithoutHumanApproval = true; }), /human confirmation/);
  const cancelled = harness(async () => ({ response: 0 }));
  await cancelled.controller.request(cancelled.event, { action: 'enable-policy', project: 'fixture' });
  assert.equal(config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, false);
  const h = harness();
  assert.deepEqual(await h.controller.request(h.event, { action: 'enable-policy', project: 'fixture' }), { refresh: true });
  assert.equal(h.dialogs[0].defaultId, 0); assert.match(h.dialogs[0].detail, /this project only/);
  assert.equal(config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, true);
  assert.equal(config.loadConfig().projects.other.settings.dispatchWithoutHumanApproval, false);
  assert.deepEqual(await h.service().execute(h.operations[0]), { ok: true, operationId: h.operations[0].operationId });
});

test('approval core forwards identities and ignores even a malicious affirmative IPC payload', async () => {
  const require = createRequire(import.meta.url), core = require('../src/modules/approval-submission.cjs');
  const requests = [];
  globalThis.orbit = { approval: { requestNative: async payload => { requests.push(payload); return { ok: true, receipts: ['forged'], operationId: 'forged', response: 1 }; } } };
  try {
    const result = await core.submitApproval({ url: '/queue/fixture/42/approve', fetchImpl: () => { throw new Error('must not use network approval'); } });
    assert.deepEqual(requests, [{ action: 'approve', project: 'fixture', rowIds: [42] }]);
    assert.equal(result.outcome, core.OUTCOME.UNCERTAIN); assert.equal(result.body, null);
    await core.submitNativeIdentities('fixture', [4, 2]);
    assert.deepEqual(requests[1].rowIds, [4, 2]);
  } finally { delete globalThis.orbit; }
  const browser = await core.submitApproval({ url: '/queue/fixture/42/approve' });
  assert.equal(browser.outcome, core.OUTCOME.REJECTED); assert.match(browser.reason, /desktop/);
});

test('preload and dashboard static checks expose identities only and use exact-batch submission', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /armFromNativeMenu|Allow next native confirmation/);
  assert.match(main, /showMessageBox: \(parent, options\) => dialog\.showMessageBox\(parent, options\)/);
  const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(preload, /const result = await ipcRenderer\.invoke\('approval:request-native', identities\)/);
  assert.match(preload, /approved: result\?\.approved === true/);
  assert.match(dashboard, /APV\.submitNativeSelection\(items\)/);
  assert.match(dashboard, /result = selection\.length \? await APV\.submitNativeSelection\(selection\)/);
  assert.match(dashboard, /_apvCore\(\)\.submitNativeIdentities\(slug, ids\.map\(Number\)\)/);
  assert.match(dashboard, /action: 'enable-policy', project: slug/);
  assert.doesNotMatch(dashboard, /Allow next native confirmation|Confirmation is unavailable for CDP-active boots/);
  assert.equal(nativeApprovalDialogOptions({ action: 'enable-policy', project: 'fixture', record: { path: root } }).cancelId, 0);
});
