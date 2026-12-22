// Real dashboard handler -> isolated preload -> main controller -> disposable
// authority -> real dispatch route. Browser activation and process launch are mocked.
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeApprovalController } from '../electron/native-approval-confirmation.js';
import { nativeApprovedTransport } from './helpers/native-dispatch-transport.mjs';
import { createAuthorityRouteHarness, buildDashboardHarness, makeButton, extractFunction, pipelineSource } from './helpers/approval-handler-harness.mjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-click-7987-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  other: { path: join(root, 'other'), settings: { dispatchWithoutHumanApproval: false } },
} }));
let launchBarrier = null;
let onLaunch = null;
const authority = await createAuthorityRouteHarness({ spawnClaudeCode: async (...args) => {
  authority.launches.push(args);
  onLaunch?.();
  if (launchBarrier) await launchBarrier;
} });
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const savedOrbit = globalThis.orbit, savedFetch = globalThis.fetch;
test.after(async () => {
  globalThis.orbit = savedOrbit; globalThis.fetch = savedFetch;
  authority.db.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(root, { recursive: true, force: true });
});
const receipts = id => authority.db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ?').all(id);
function fixture({ activated = true, active = true, count = 1, transport, project = 'fixture' } = {}) {
  const ids = Array.from({ length: count }, () => authority.queue.enqueue(project,
    '[Fixture] Prompt #NEXT — approval click\ncomplexity: low\naudit: false\n\nDisposable work.', null, 'pending_approval'));
  const frame = { url: 'http://127.0.0.1:4853/' };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  let dialogs = 0;
  const controller = createNativeApprovalController({ getWindow: () => window, getOrigin: () => 'http://127.0.0.1:4853',
    dispatchApproved: nativeApprovedTransport((url, init) => fetchImpl(url, init)),
    bootCdpState: { active }, createService: confirmNative => createNativeApprovalService({
      db: authority.db, configAuthority: authority.config.nativeConfigAuthority, confirmNative,
    }), showMessageBox: async (_parent, options) => { dialogs++; assert.equal(options.defaultId, 0); assert.fail('Approve must not open any confirmation dialog'); } });
  const activation = { isActive: activated }, exposed = {}, ipcRenderer = new EventEmitter();
  ipcRenderer.sendSync = () => ({ enabled: false });
  ipcRenderer.invoke = (channel, identities) => {
    assert.equal(channel, 'approval:request-native');
    return controller.request({ sender: contents, senderFrame: frame }, identities);
  };
  vm.runInNewContext(preload, {
    require: name => { assert.equal(name, 'electron'); return { ipcRenderer,
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } } }; },
    process: { argv: [], platform: 'win32' }, localStorage: { getItem: () => null },
    navigator: { userActivation: activation }, console,
  });
  globalThis.orbit = exposed.orbit;
  const fetchImpl = transport || (async (url, init) => {
    const match = url.match(/^\/queue\/([^/]+)\/(\d+)\/dispatch-approved$/);
    assert.ok(match, url); assert.equal(init.method, 'POST');
    const result = await authority.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: match[1], id: Number(match[2]) } });
    return { ok: result.status === 200, status: result.status, json: async () => result.body };
  });
  globalThis.fetch = fetchImpl;
  const ui = buildDashboardHarness({ fetchImpl, rows: ids.map(id => ({ queueRowId: id, id: `q${id}`, project, status: 'pending_approval', complexity: 'low' })) });
  const button = makeButton(ui.document, ids[0]);
  const click = () => ui.api.pipelineApproveQueueItem(project, ids[0], 'Fixture', 'NEXT', button);
  return { ids, ui, button, click, activation, window, dialogs: () => dialogs };
}

for (const active of [true, false, null]) {
  test(`one click approves and dispatches without confirmation, CDP=${active}`, async () => {
    const f = fixture({ active }); const result = await f.click();
    assert.equal(result.outcome, 'confirmed'); assert.equal(f.dialogs(), 0);
    assert.equal(receipts(f.ids[0]).length, 1);
    assert.equal(result.body.entry.id, f.ids[0]);
    assert.equal(f.ui.calls.applied[0].serverItem.status, 'pending');
    assert.equal(f.ui.calls.titlebar.length, 1); assert.equal(f.ui.calls.toasts.length, 0);
    assert.equal(f.ui.core.isInFlight(f.ids[0]), false);
  });
}
test('a programmatic call without user activation creates no receipt or launch', async () => {
  const launches = authority.launches.length, f = fixture({ activated: false });
  const result = await f.click();
  assert.equal(result.outcome, 'uncertain'); assert.equal(receipts(f.ids[0]).length, 0);
  assert.equal(authority.launches.length, launches); assert.equal(f.button.disabled, false);
  assert.equal(f.ui.calls.applied.length, 0); assert.match(f.ui.calls.toasts[0].msg, /Click Approve/);
  assert.equal(f.ui.calls.fetch.length, 0);
  await assert.rejects(globalThis.orbit.approval.requestNative({ action: 'approve', project: 'fixture', rowIds: f.ids, response: 1, userActivation: true }), /Automated approval/);
  assert.equal(receipts(f.ids[0]).length, 0);
});
test('a refused request exposes its reason and the next real click can retry', async () => {
  const f = fixture({ activated: false });
  assert.equal((await f.click()).outcome, 'uncertain');
  assert.match(f.ui.calls.toasts[0].msg, /Automated approval is not permitted/);
  assert.equal(receipts(f.ids[0]).length, 0); assert.equal(f.button.disabled, false);
  f.activation.isActive = true;
  assert.equal((await f.click()).outcome, 'confirmed'); assert.equal(receipts(f.ids[0]).length, 1);
});
test('a focused-frame validation failure is surfaced with no approval', async () => {
  const f = fixture(); f.window.isFocused = () => false;
  assert.equal((await f.click()).outcome, 'uncertain');
  assert.match(f.ui.calls.toasts[0].msg, /focused Orbit desktop/);
  assert.equal(receipts(f.ids[0]).length, 0); assert.equal(f.ui.calls.fetch.length, 0);
});
test('an Orbit number suffix preserves the approval created by one click', async () => {
  const f = fixture();
  authority.db.prepare("UPDATE prompts SET prompt_number = '88099', authoritative_prompt_number = '88099', content = replace(content, '#NEXT', '#88099') WHERE id = ?").run(f.ids[0]);
  await f.click();
  const before = authority.db.prepare('SELECT * FROM prompts WHERE id = ?').get(f.ids[0]);
  const { resolveDispatchApproval } = await import('../src/dispatch-approval-authority.js');
  const changed = authority.queue.suffixClaimedPromptInTransaction(authority.db, before,
    { suffixLabel: `${before.prompt_number}a`, evidence: 'queue_history', reason: 'fixture collision' });
  assert.equal(changed.changed, true, JSON.stringify(changed)); assert.equal(changed.approvalCarried, true, JSON.stringify(changed));
  const after = authority.db.prepare('SELECT * FROM prompts WHERE id = ?').get(f.ids[0]);
  assert.equal(resolveDispatchApproval(after, { db: authority.db }).authority, 'human_approved');
});
test('exact batch succeeds through durable dispatch evidence for every selected row', async () => {
  const f = fixture({ count: 3 });
  const result = await f.ui.core.submitNativeIdentities('fixture', f.ids);
  assert.equal(result.outcome, 'confirmed'); assert.equal(f.dialogs(), 0);
  for (const id of f.ids) assert.equal(receipts(id).length, 1);
  assert.match(f.ui.core.describeOutcome(result), /^Approved\. 3 prompt\(s\) have not started\./);
});
test('Approve all reports confirmed counts and success feedback from the real dashboard handler', async () => {
  const f = fixture({ count: 3 });
  f.ui.deps.state.pipelineData = [...f.ui.rows.values()];
  const tally = await f.ui.api.pipelineApproveAllQueued();
  assert.deepEqual(tally, { confirmed: 3, rejected: 0, uncertain: 0, skipped: 0 });
  assert.equal(f.ui.calls.toasts.length, 1);
  assert.match(f.ui.calls.toasts[0].msg, /^Approved\. 3 prompt\(s\) have not started\./);
  assert.equal(f.ui.calls.toasts[0].type, 'success');
  assert.equal(f.dialogs(), 0);
  for (const id of f.ids) assert.equal(receipts(id).length, 1);
});
test('a committed batch preserves approval and exposes a refused dispatch member', async () => {
  let calls = 0;
  const f = fixture({ count: 2, transport: async () => {
    calls++; return calls === 1 ? { ok: true, status: 200, json: async () => ({ ok: true }) }
      : { ok: false, status: 409, json: async () => ({ error: 'Prompt changed before dispatch' }) };
  } });
  const result = await f.ui.core.submitNativeIdentities('fixture', f.ids);
  assert.equal(result.outcome, 'confirmed'); assert.equal(calls, 2); assert.equal(result.refresh, true);
  assert.equal(result.body.dispatchRejected, true); assert.match(f.ui.core.describeOutcome(result), /Dispatch refused: Prompt changed/);
});
test('lost or unreadable dispatch replies preserve committed approval and unknown launch', async () => {
  for (const transport of [async () => { throw new Error('connection lost'); },
    async () => ({ ok: true, status: 200, json: async () => { throw new Error('truncated response'); } })]) {
    const f = fixture({ transport }); const result = await f.click();
    assert.equal(result.outcome, 'confirmed'); assert.equal(result.refresh, true);
    assert.equal(result.body.launchUnknown, true); assert.equal(result.body.launched, null);
    assert.equal(receipts(f.ids[0]).length, 1); assert.equal(f.ui.calls.applied.length, 0);
    assert.match(f.ui.calls.toasts[0].msg, /^Approved\. Launch status could not be confirmed/);
    assert.equal(f.button.disabled, true); assert.equal(f.ui.calls.titlebar.length, 0);
  }
});

test('actual dashboard request budget cannot undo native approval after delayed dispatch', async () => {
  const budget = fixture().ui.core.MUTATION_TIMEOUT_MS;
  const message = pipelineSource.match(/const RP_MUTATION_TIMEOUT_MESSAGE = ([^;]+);/)[0];
  for (let iteration = 0; iteration < 12; iteration++) {
    let fire, armedBudget, signal, release;
    const dispatches = [];
    launchBarrier = new Promise(resolve => { release = resolve; });
    const transport = vm.createContext({ AbortController, Error, Promise, RP_MUTATION_TIMEOUT_MS: budget,
      setTimeout: (callback, ms) => { fire = callback; armedBudget = ms; return 1; }, clearTimeout: () => {},
      fetch: async (url, init) => {
        signal = init.signal;
        const id = Number(url.split('/')[3]);
        const dispatch = authority.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'fixture', id } });
        dispatches.push(dispatch);
        const result = await dispatch;
        return { ok: result.status === 200, status: result.status, json: async () => result.body };
      },
    });
    vm.runInContext(`${message}\n${extractFunction(pipelineSource, '_rpFetchWithOptimisticTimeout')}\nthis.request = _rpFetchWithOptimisticTimeout;`, transport);
    const f = fixture({ transport: transport.request }), before = authority.launches.length;
    const clicked = f.click();
    try {
      for (let turn = 0; (!fire || authority.launches.length === before) && turn < 100; turn++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(typeof fire, 'function'); assert.equal(armedBudget, budget);
      assert.equal(receipts(f.ids[0]).length, 1);
      fire();
      const result = await clicked;
      assert.equal(signal.aborted, true); assert.equal(result.outcome, 'confirmed');
      assert.equal(result.body.launched, null); assert.equal(result.body.launchUnknown, true);
      assert.equal(f.ui.calls.applied.length, 0); assert.equal(f.ui.calls.titlebar.length, 0);
      assert.match(f.ui.calls.toasts[0].msg, /^Approved\. Launch status could not be confirmed/);
      assert.equal(f.ui.core.isInFlight(f.ids[0]), false);
      assert.equal(authority.launches.length, before + 1);
      assert.equal(authority.config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, false);
    } finally { release(); launchBarrier = null; await clicked; await Promise.all(dispatches); }
  }
});

test('lost native response cannot prevent main dispatch after its receipt committed', async () => {
  const f = fixture(), native = globalThis.orbit.approval.requestNative;
  const before = authority.launches.length;
  globalThis.orbit = { approval: { requestNative: async identities => { await native(identities); throw new Error('IPC response lost'); } } };
  const result = await f.click();
  assert.equal(result.outcome, 'uncertain'); assert.equal(result.nativeError, true);
  assert.equal(receipts(f.ids[0]).length, 1); assert.equal(f.ui.calls.fetch.length, 0);
  assert.equal(authority.launches.length, before + 1);
  assert.match(f.ui.calls.toasts[0].msg, /IPC response lost/);
});

test('#8006 stress: distinct clicks all dispatch while duplicates coalesce, with agent approval off', async () => {
  const f = fixture({ count: 30 }), before = authority.launches.length;
  let release, allStarted;
  const started = new Promise(resolve => { allStarted = resolve; });
  launchBarrier = new Promise(resolve => { release = resolve; });
  onLaunch = () => { if (authority.launches.length === before + f.ids.length) allStarted(); };
  const submissions = f.ids.flatMap(id => [
    f.ui.core.submitNativeIdentities('fixture', [id]), f.ui.core.submitNativeIdentities('fixture', [id]),
  ]);
  try {
    await started;
    assert.equal(authority.launches.length, before + 30);
    for (const id of f.ids) assert.equal(receipts(id).length, 1);
    release();
    for (const result of await Promise.all(submissions)) assert.equal(result.outcome, 'confirmed');
    assert.equal(f.dialogs(), 0);
    assert.equal(authority.config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, false);
  } finally { release(); launchBarrier = null; onLaunch = null; await Promise.all(submissions); }
});

test('#8006 an accepted click survives focus/activation loss without accepting a subsequent unactivated call', async () => {
  const f = fixture({ count: 2 });
  const first = f.ui.core.submitNativeIdentities('fixture', [f.ids[0]]);
  f.window.isFocused = () => false;
  f.activation.isActive = false;
  assert.equal((await first).outcome, 'confirmed');
  assert.equal(receipts(f.ids[0]).length, 1);
  assert.equal((await f.ui.core.submitNativeIdentities('fixture', [f.ids[1]])).outcome, 'uncertain');
  assert.equal(receipts(f.ids[1]).length, 0);
});

test('#8006 pipeline Approve All captures and dispatches both projects without a modal', async () => {
  const a = fixture({ count: 2 }), b = fixture({ project: 'other', count: 2 });
  b.ui.deps.state.pipelineData = [...a.ui.rows.values(), ...b.ui.rows.values()];
  const before = authority.launches.length;
  const tally = await b.ui.api.pipelineApproveAllQueued();
  assert.deepEqual(tally, { confirmed: 4, rejected: 0, uncertain: 0, skipped: 0 });
  assert.equal(authority.launches.length, before + 4);
  for (const id of [...a.ids, ...b.ids]) assert.equal(receipts(id).length, 1);
  assert.equal(b.dialogs(), 0);
  assert.match(b.ui.calls.toasts[0].msg, /fixture: Approved.*other: Approved/s);
});

test('#8006 project Approve All uses exactly the displayed selection with no network prefetch', async () => {
  const f = fixture({ count: 3 }), before = authority.launches.length;
  const control = f.ui.document.createElement('button');
  control.dataset.approvalSelection = JSON.stringify(f.ids.slice(0, 2).map(queueRowId => ({ project: 'fixture', queueRowId })));
  const clicked = f.ui.api.pdQueueApproveAll('fixture', control);
  f.activation.isActive = false;
  control.dataset.approvalSelection = '[]';
  const result = await clicked;
  assert.equal(result.outcome, 'confirmed');
  assert.equal(authority.launches.length, before + 2);
  assert.equal(f.ui.calls.fetch.length, 0);
  assert.equal(receipts(f.ids[0]).length, 1); assert.equal(receipts(f.ids[1]).length, 1);
  assert.equal(receipts(f.ids[2]).length, 0);
});

test('#8006 mixed-project refusal reports per-project outcomes without discarding another valid click', async () => {
  const a = fixture(), b = fixture({ project: 'other' });
  authority.db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run('cancelled', b.ids[0]);
  const result = await a.ui.core.submitNativeSelection([...a.ui.rows.values(), ...b.ui.rows.values()]);
  assert.equal(result.tally.confirmed, 1);
  assert.equal(result.tally.uncertain + result.tally.rejected, 1);
  assert.equal(receipts(a.ids[0]).length, 1); assert.equal(receipts(b.ids[0]).length, 0);
  assert.match(a.ui.core.describeOutcome(result), /fixture: Approved.*other:/s);
});

test('#8006 prepared approval retains saved truth when execution fails', async () => {
  const f = fixture();
  globalThis.orbit = { approval: { requestNative: async () => ({ ok: false, approved: true,
    result: { error: 'Execution could not be confirmed.' } }) } };
  for (const url of ['/coordinators/1/approve-gate1', '/api/security/fixes/example/approve', '/api/security/plans/plan/steps/1/approve']) {
    const result = await f.ui.core.submitApproval({ url, init: { body: JSON.stringify({ previewHash: 'reviewed' }) } });
    assert.equal(result.outcome, 'confirmed'); assert.equal(result.body.approved, true);
    assert.equal(result.body.launchUnknown, true);
    assert.match(f.ui.core.describeOutcome(result), /^Approved\. Execution could not be confirmed/);
  }
  const button = f.ui.document.createElement('button'); button.id = 'gate1-approve-1';
  f.ui.document.body.appendChild(button);
  const result = await f.ui.api.gate1Approve(1);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(button.textContent, 'Approved');
  assert.equal(f.ui.calls.coordViewSwitches || 0, 0);
  assert.match(f.ui.calls.toasts.at(-1).msg, /^Approved\./);
});

test('refresh-only or mismatched native settlement cannot claim committed approval', async () => {
  for (const settlement of [{ refresh: true }, { approved: true, project: 'other', rowIds: [1] }]) {
    const f = fixture({ transport: async () => { throw new Error('dispatch connection lost'); } });
    globalThis.orbit = { approval: { requestNative: async () => settlement } };
    const result = await f.click();
    assert.equal(result.outcome, 'uncertain'); assert.equal(receipts(f.ids[0]).length, 0);
    assert.equal(f.ui.calls.applied.length, 0);
  }
});

test('an explicit uncommitted native settlement refuses dispatch', async () => {
  const f = fixture(); globalThis.orbit = { approval: { requestNative: async () => ({ approved: false }) } };
  const before = authority.launches.length, result = await f.click();
  assert.equal(result.outcome, 'rejected'); assert.equal(f.ui.calls.fetch.length, 0);
  assert.equal(authority.launches.length, before); assert.equal(receipts(f.ids[0]).length, 0);
});

test('mixed bulk launch replies preserve exact approval and disclose every uncertain or refused member', async () => {
  let member = 0;
  const f = fixture({ count: 3, transport: async () => {
    member++;
    if (member === 1) return { ok: true, status: 200, json: async () => ({ approved: true, launched: true, launchMessage: 'Started.' }) };
    if (member === 2) throw new Error('connection lost');
    return { ok: false, status: 403, json: async () => ({ error: 'Approval revoked before dispatch' }) };
  } });
  const result = await f.ui.core.submitNativeIdentities('fixture', f.ids);
  assert.equal(result.outcome, 'confirmed'); assert.equal(result.body.launchUnknown, true);
  assert.equal(result.body.dispatchRejected, true); assert.equal(result.body.launched, null);
  assert.deepEqual(result.dispatchOutcomes.map(item => item.outcome), ['confirmed', 'uncertain', 'rejected']);
  assert.match(f.ui.core.describeOutcome(result), /1 prompt\(s\).*unconfirmed.*Dispatch refused: Approval revoked/);
  f.ids.forEach(id => assert.equal(receipts(id).length, 1));
});
