import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const testDir = mkdtempSync(join(tmpdir(), 'orbit-input-8010a-'));
process.env.ORBIT_CONFIG_DIR = testDir;
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir, projects: {
  'input-fixture': { path: testDir }, 'input-validation-fixture': { path: testDir },
} }));
const queue = await import('../src/queue.js');
const { nativeConfigAuthority } = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { buildNeedsYouInventory } = await import('../src/needs-you.js');
await queue.initQueue();
const db = queue.getDb();
process.on('exit', () => { try { rmSync(testDir, { recursive: true, force: true }); } catch {} });
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const dashboard = read('src/dashboard.html');
const server = read('src/server.js');
const launch = read('src/spawn/spawn-claude-code.js');

function browser(initialStorage = null) {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'http://localhost' });
  const w = dom.window;
  if (initialStorage) w.localStorage.setItem('orbit.notifications.v1', initialStorage);
  w.eval(read('src/modules/state.js'));
  w.eval(read('src/modules/needs-input-notification.js'));
  const handlers = new Map();
  const headers = [], actions = [], notices = [];
  Object.assign(w, {
    _sseRouter: { on: (name, handler) => handlers.set(name, handler) },
    _getNotificationState: () => w.orbitNotificationStore,
    _projectDisplayName: value => value,
    state: { settings: {} }, triggerWindowGlow() {},
    orbit: { isElectron: true, send: (...args) => notices.push(args) },
    closeNotificationPanel() {},
    rpPipelineOpenCli: (...args) => actions.push(['cli', ...args]),
    openNeedsYouForPipelineItem: (...args) => actions.push(['needs-you', ...args]),
    _sseSchedulePipelineRender() {}, tlHandleSSE() {},
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
    showHeaderNotification(text) {
      const el = w.document.createElement('div'); el.textContent = text;
      el._dismiss = () => { el.dismissed = true; }; headers.push(el); return el;
    },
  });
  const start = dashboard.indexOf('const _orbitNeedsInputHeaders = new Map();');
  const end = dashboard.indexOf('// prompt-completed — single handler', start);
  w.eval(dashboard.slice(start, end));
  return { dom, w, handlers, headers, actions, notices, store: w.orbitNotificationStore };
}

async function stoppedLaunch({ invalid = false } = {}) {
  const id = queue.enqueue(invalid ? 'input-validation-fixture' : 'input-fixture', `[Orbit] Prompt #8010a — actionable ${invalid ? 'validation' : 'setup'}`, null, 'pending_approval');
  db.prepare('UPDATE prompts SET prompt_number=?, authoritative_prompt_number=? WHERE id=?').run('8010a', '8010a', id);
  // Exercise the real native receipt authority in this disposable database;
  // the dialog callback is a fixture, never an approval of an operator row.
  const native = createNativeApprovalService({ db, configAuthority: nativeConfigAuthority, confirmNative: async () => true });
  const approval = await native.execute(native.prepare({ action: 'approve', project: invalid ? 'input-validation-fixture' : 'input-fixture', rowIds: [id] }));
  assert.equal(approval.ok, true, approval.error);
  const claim = queue.claimPromptForRunner(id, { source: 'input-test', maxParallel: 1 });
  assert.equal(claim.ok, true, claim.reason);
  const row = queue.getById(id);
  claim.launchAttemptId = row.launch_attempt_id;
  const events = [];
  const error = Object.assign(new Error(invalid ? 'not an exact worktree' : 'Permission denied writing host trust store'),
    invalid ? { code: 'GROK_WORKSPACE_INVALID' } : {});
  const context = vm.createContext({
    _nativeRunner: 'grok', projectRoot: '/registered', _executionRoot: '/linked/module', row, claim,
    slug: row.project, sessionId: 'never-registered',
    _runLaunchStage: async (_stage, fn) => fn(), ensureGrokRegisteredTrust: async () => { throw error; },
    queueReleaseLaunchClaim: queue.releaseLaunchClaim, queueMarkNeedsInput: queue.markNeedsInput,
    queueMergeMetadata: queue.mergeMetadata, broadcastDeployEvent: event => events.push(event),
    _completeLaunchStage() {}, failLaunchSetup() { assert.fail('release must succeed'); },
    releaseLock() {}, _exitPreRegistration: (stage, question) => ({ stage, question }),
  });
  const start = launch.indexOf("      if (_nativeRunner === 'grok') {\n        try {\n          await _runLaunchStage('agent_trust'");
  const end = launch.indexOf('      const _nativeEnv =', start);
  assert.ok(start > 0 && end > start);
  await vm.runInContext(`(async () => { ${launch.slice(start, end)} })()`, context);
  assert.equal(queue.getById(id).owner_pid, null);
  return { id, events, row: queue.getById(id) };
}

function recoveryRoute() {
  const calls = [];
  let handler;
  const context = vm.createContext({
    app: { post(_route, ...args) { handler = args.at(-1); } },
    requireLocalhostOrToken() {}, express: { json: () => () => {} },
    queueGetById: queue.getById, queueMergeMetadata: queue.mergeMetadata,
    queueResumeParkedNeedsInput: queue.resumeParkedNeedsInput,
    config: { projects: { 'input-fixture': { path: '/registered' }, 'input-validation-fixture': { path: '/registered' } } },
    ensureGrokRegisteredTrust: async () => { calls.push('trust'); await Promise.resolve(); },
    activeCodeProcesses: new Map(), isProcessAlive: () => true,
    broadcastDeployEvent: event => calls.push(event.type),
    setImmediate: fn => fn(), spawnClaudeCode: (...args) => calls.push(['spawn', ...args]),
  });
  const start = server.indexOf("  app.post('/api/queue/:id/trust-grok-folder'");
  const end = server.indexOf("  app.post('/api/queue/:id/answer-input'", start);
  vm.runInContext(server.slice(start, end), context);
  const run = async id => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ params: { id: String(id) } }, res); return res;
  };
  return { calls, run, context };
}

test('#8010a real pre-registration release, durable full question, Needs You recovery and one approved retry', async () => {
  const f = await stoppedLaunch();
  assert.equal(f.row.metadata.launchPreparation.registered, false);
  const approval = db.prepare('SELECT content, approval_receipt_id, approval_subject_hash, pre_approved FROM prompts WHERE id=?').get(f.id);
  const b = browser();
  try {
    b.w.fetch = async () => ({ ok: true, json: async () => queue.getById(f.id) });
    const event = f.events.find(e => e.type === 'needs-input');
    assert.equal(event.headless, true);
    await Promise.all(Array.from({ length: 30 }, () => b.handlers.get('needs-input')({ ...event, headless: false, sessionId: 'fake-cli' })));
    assert.equal(b.store.notifications.items.length, 1);
    assert.equal(b.headers.length, 1);
    assert.equal(b.notices.length, 1);
    const n = b.store.notifications.items[0];
    assert.equal(n.meta.question, f.row.needs_input_question);
    assert.ok(n.meta.question.length > 100);
    assert.equal(n.meta.action.type, 'needs-you');
    assert.equal(n.meta.recoveryLink, `/api/queue/item/${f.id}`);
    b.headers[0].click();
    assert.deepEqual(b.actions, [['needs-you', f.row.project, f.id]]);
    const inventory = buildNeedsYouInventory({ rows: [f.row] });
    assert.equal(inventory.needsYou[0].actions[0].type, 'trust-grok-folder');
    const saved = b.w.localStorage.getItem('orbit.notifications.v1');
    const restored = browser(saved);
    assert.equal(restored.store.notifications.items[0].meta.question, f.row.needs_input_question);
    restored.dom.window.close();
    const route = recoveryRoute();
    const results = await Promise.all(Array.from({ length: 20 }, () => route.run(f.id)));
    assert.equal(results.filter(r => r.code === 200).length, 1);
    assert.equal(route.calls.filter(c => Array.isArray(c) && c[0] === 'spawn').length, 1);
    assert.deepEqual(db.prepare('SELECT content, approval_receipt_id, approval_subject_hash, pre_approved FROM prompts WHERE id=?').get(f.id), approval);
    assert.equal(db.prepare('SELECT count(*) AS n FROM prompts WHERE id=?').get(f.id).n, 1);
    assert.equal(queue.getById(f.id).status, 'pending');
    await b.w._refreshNeedsInputNotification(event, { quiet: true });
    assert.equal(b.store.notifications.items.length, 1);
    assert.equal(b.store.notifications.items[0].meta.resolved, true);
    assert.equal(b.store.getVisibleNotifications().length, 0);
    assert.equal(b.store.notifications.items[0].meta.question, f.row.needs_input_question);
    const retry = queue.claimPromptForRunner(f.id, { source: 'input-test-retry', maxParallel: 1 });
    assert.equal(retry.ok, true, retry.reason);
    assert.equal(queue.claimPromptForRunner(f.id, { source: 'duplicate-retry', maxParallel: 1 }).ok, false);
    queue.releaseLaunchClaim(f.id, 'fixture cleanup');
  } finally { b.dom.window.close(); }
});

test('#8010a validation defects have workspace review and cannot repeat folder consent', async () => {
  const f = await stoppedLaunch({ invalid: true });
  const item = buildNeedsYouInventory({ rows: [f.row] }).needsYou[0];
  assert.equal(item.title, 'Grok workspace validation failed');
  assert.equal(item.actions[0].type, 'inspect');
  assert.equal(item.actions.some(a => a.type === 'trust-grok-folder'), false);
  assert.match(f.row.needs_input_question, /consent cannot repair/);
  const route = recoveryRoute();
  assert.equal((await route.run(f.id)).code, 409);
  assert.equal(route.calls.length, 0);
});

test('#8010a reordered event reads and clear/reconnect reconcile one persisted notification', async () => {
  const b = browser();
  const evt = { project: 'input-fixture', queueRowId: 81 };
  const pending = [];
  const row = { id: 81, project: evt.project, status: 'needs_input', needs_input_question: 'Full question\nwith <markup> & details', metadata: { launchPreparation: { registered: false } } };
  try {
    b.w.fetch = () => new Promise(resolve => pending.push(resolve));
    const first = b.w._refreshNeedsInputNotification(evt);
    const second = b.w._refreshNeedsInputNotification(evt);
    pending[1]({ ok: true, json: async () => row }); await second;
    pending[0]({ ok: true, json: async () => ({ ...row, needs_input_question: 'stale text' }) }); await first;
    assert.equal(b.store.notifications.items[0].meta.question, row.needs_input_question);
    const late = b.w._refreshNeedsInputNotification(evt);
    b.handlers.get('needs-input-cleared')(evt);
    pending[3]({ ok: true, json: async () => ({ ...row, status: 'pending', needs_input_answer: 'answered' }) });
    await new Promise(resolve => setImmediate(resolve));
    pending[2]({ ok: true, json: async () => row }); await late;
    assert.equal(b.store.notifications.items.length, 1);
    assert.equal(b.store.notifications.items[0].meta.resolved, true);
    b.w.fetch = async url => ({ ok: true, json: async () => url === '/api/needs-you' ? { items: [{ kind: 'needs_input', project: evt.project, queueRowId: 81 }] } : row });
    await b.w._reconcileNeedsInputNotifications();
    await b.w._reconcileNeedsInputNotifications();
    assert.equal(b.store.notifications.items.length, 1);
    assert.equal(b.store.notifications.items[0].meta.resolved, false);
    assert.equal(b.store.notifications.items[0].repeatCount, 1);
    assert.equal(b.notices.length, 1, 'quiet reconnect does not re-notify');
    // A delayed clear while the current row still needs input is reconciled.
    b.handlers.get('needs-input-cleared')(evt);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(b.store.notifications.items[0].meta.resolved, false);
  } finally { b.dom.window.close(); }
});

test('#8010a actual live native PTY gate opens its session and sends one native key under duplicate recovery', async () => {
  const id = queue.enqueue('input-fixture', '[Orbit] Prompt #8010a — live native gate', null, 'pending');
  queue.markNeedsInput(id, 'Native folder gate', 'native screen');
  db.prepare("UPDATE prompts SET status='awaiting_input' WHERE id=?").run(id);
  queue.mergeMetadata(id, { grokTrust: { state: 'awaiting-native-input', path: '/linked/module', sessionId: 'real-pty' } });
  const b = browser();
  try {
    b.w.fetch = async () => ({ ok: true, json: async () => queue.getById(id) });
    await b.w._refreshNeedsInputNotification({ project: 'input-fixture', queueRowId: id });
    b.headers[0].click();
    assert.deepEqual(JSON.parse(JSON.stringify(b.actions)), [['cli', 'real-pty', 'input-fixture', id, { userInitiated: true }]]);
    const route = recoveryRoute();
    const writes = [];
    route.context.activeCodeProcesses.set('real-pty', { queueRowId: id, sessionId: 'real-pty', _awaitingInput: true, pid: 99,
      _child: { _ptyChild: { write: key => writes.push(key) } },
      _clearNeedsInput() { db.prepare("UPDATE prompts SET status='running', needs_input_question=NULL WHERE id=?").run(id); return true; } });
    const results = await Promise.all(Array.from({ length: 20 }, () => route.run(id)));
    assert.equal(results.filter(r => r.code === 200).length, 1);
    assert.deepEqual(writes, ['y\r']);
    assert.equal(route.calls.some(c => Array.isArray(c) && c[0] === 'spawn'), false);
  } finally { b.dom.window.close(); }
});

test('#8010a complete notification details escape text and expose a keyboard-accessible recovery action', () => {
  const b = browser();
  try {
    Object.assign(b.w, { _notificationMeta: item => item.meta, _notificationIsPromptFailure: () => false,
      _notificationPanelMessageText: item => item.message, _formatNotificationTime: () => 'recent',
      _escapeNotificationText: text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;') });
    const start = dashboard.indexOf('function _renderNotificationEntry(');
    const end = dashboard.indexOf('function _projectDisplayName(', start);
    b.w.eval(dashboard.slice(start, end));
    const question = 'Full question\n<script>danger</script>\n' + 'long detail '.repeat(100);
    const html = b.w._renderNotificationEntry({ id: 'n1', type: 'warning', message: 'Needs input', timestamp: new Date(),
      meta: { kind: 'needs-input', question, action: { type: 'needs-you' } } });
    const container = b.w.document.createElement('div'); container.innerHTML = html;
    assert.equal(container.querySelector('details div').textContent, question);
    assert.equal(container.querySelectorAll('script').length, 0);
    assert.equal(container.querySelector('button').textContent, 'Open Needs You');
  } finally { b.dom.window.close(); }
});

test('#8010a an old recovery cannot resume a newer stopped attempt at the same path', async () => {
  const id = queue.enqueue('input-fixture', '[Orbit] Prompt #8010a — attempt fence fixture', null, 'pending');
  queue.markNeedsInput(id, 'Same question', 'setup');
  queue.mergeMetadata(id, { grokTrust: { state: 'setup-required', path: '/linked/module', launchAttemptId: 'old-attempt' } });
  const route = recoveryRoute();
  let release;
  route.context.ensureGrokRegisteredTrust = () => new Promise(resolve => { release = resolve; });
  const pending = route.run(id);
  queue.mergeMetadata(id, { grokTrust: { state: 'setup-required', path: '/linked/module', launchAttemptId: 'new-attempt' } });
  release();
  const result = await pending;
  assert.equal(result.code, 409);
  assert.equal(queue.getById(id).status, 'needs_input');
  assert.equal(route.calls.length, 0);
});
