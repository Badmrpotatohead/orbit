import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import express from 'express';
import { getDatabase } from '../src/db-driver.js';
import { BootReadinessGate, BOOT_READINESS_CAP_MS, BOOT_HEADLESS_CAP_MS } from '../src/boot-readiness-gate.js';
import { createStartupLifecycle } from '../src/startup-lifecycle.js';
import { createBindFirstApp, runDeferredStartupTask } from '../src/startup-resilience.js';
import { runOutsideBootIoContext } from '../src/boot-io-context.js';
import { listOrbitDataSnapshots, restoreOrbitDataFromSnapshot } from '../src/orbit-data-snapshot.js';
import { probeQueueMigrationState, QUEUE_INITIALIZATION_VERSION } from '../src/queue-migration-state.js';
import { electronBinary } from './helpers/electron-binary.mjs';
import { createPromptArchiveScheduler, runPromptArchiveOffThread } from '../src/prompt-archive-maintenance.js';
import { queueMigrationContract } from './helpers/queue-migration-contract.mjs';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/startup-lifecycle-7980.mjs', import.meta.url));
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const flush = () => new Promise(resolve => setImmediate(resolve));

function disposable() {
  const dir = mkdtempSync(join(scratch, 'startup-7980-test-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: {}, settings: {} }));
  return dir;
}
function removeFixture(dir) {
  const inside = relative(scratch, resolve(dir));
  assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
  rmSync(dir, { recursive: true, force: true });
}
async function launch(dir, mode = 'normal') {
  let output;
  try {
    output = await run(electronBinary, [fixture, mode], { windowsHide: true, timeout: 120_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: dir }, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) { output = error; }
  const line = String(output.stdout || '').split(/\r?\n/).find(line => line.startsWith('{"ok":'));
  assert.ok(line, output.stderr || output.message || 'fixture did not report');
  return JSON.parse(line);
}
function raw(dir, file = 'queue.db') { return getDatabase(join(dir, file), { queueHistory: false, fileMustExist: true }); }
function probe(dir) { return probeQueueMigrationState({ orbitDir: dir, snapshots: listOrbitDataSnapshots(null, dir) }); }
function clock() {
  let tick = 0;
  const timers = [];
  return { now: () => tick,
    setTimeoutFn(fn, ms) { const item = { fn, at: tick + ms, unref() {} }; timers.push(item); return item; },
    clearTimeoutFn(item) { item.cancelled = true; },
    advance(ms) { tick += ms; for (const item of timers.filter(t => !t.cancelled && t.at <= tick)) { item.cancelled = true; item.fn(); } },
  };
}
const nav = (gate, id = 'primary') => gate.beginPrimaryNavigation({ bootId: gate.bootId, primary: true, navigationId: id });
const paint = (gate, id = 'primary') => gate.signalPaint({ bootId: gate.bootId, primary: true, navigationId: id });

test('queue migration version covers its source dependency contract', () => {
  const reviewed = {
    1: '03fb8bcd27f3a6e58f6e314486ac1f46f89cbf4c37f19d1e8e58dd9e6d9c9aad', // #7980
    // #8013 added completion_projection_* DDL to ensureCompletionRegistrationSchema.
    // Also reviewed, no queue schema/data effect: approval-lineage validation for
    // orbit_native_row_action receipts (#8002/#8006), config.json migrations in
    // loadConfig (#7963/#8019), vault.js whole-module drift.
    // Re-reviewed before v2 shipped: #8047's one-time auto_vacuum=INCREMENTAL
    // conversion changes file layout only (no table or row change), and #8046's
    // transaction phase timing in db-driver.js is instrumentation only.
    // Re-reviewed for #8045/#8048/#8050/#8051 and #8058-#8061 (worktree removal
    // staging/asar sweep, publication writer-gate timeout classification,
    // registration projection label, plugin queue-only prompts, completion-log
    // drift projection, git marker batching): no queue schema or row change.
    2: '469279d9ae09a76d6d370d7c3f92504f620c71b2643578450f5bc9c0f170c2c7',
    // #8281 adds expression indexes for plugin external refs to both partitions.
    3: '685847cda72ab3bb448d1ed7fc3b431815f4e88a207928b54e178b7df79150f1',
  };
  assert.equal(queueMigrationContract().hash, reviewed[QUEUE_INITIALIZATION_VERSION],
    'Review changed initialization dependencies; schema/data changes require a new QUEUE_INITIALIZATION_VERSION and reviewed contract digest.');
});

test('repeated real initialization preserves current schema and never snapshots or compacts', async () => {
  const dir = disposable();
  try {
    const first = await launch(dir);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.snapshots, 1);
    const database = raw(dir);
    const schemaVersion = database.pragma('schema_version', { simple: true });
    database.close();
    for (let index = 0; index < 6; index++) {
      const current = await launch(dir, 'current');
      assert.equal(current.ok, true, current.error);
      assert.equal(current.snapshots, 1);
      assert.ok(current.stages.some(stage => stage.name === 'migrations-current'));
      assert.ok(!current.stages.some(stage => stage.name === 'snapshot-complete'));
    }
    const after = raw(dir);
    assert.equal(after.pragma('schema_version', { simple: true }), schemaVersion, 'no recurring trigger/index rebuilds');
    assert.equal(after.pragma('user_version', { simple: true }), QUEUE_INITIALIZATION_VERSION);
    after.close();
    assert.doesNotMatch(readFileSync(join(dir, 'orbit.log'), 'utf8'), /startup compaction/);
    assert.equal(probe(dir).required, false);
  } finally { removeFixture(dir); }
});

test('schema drift, missing history, unknown versions and config data migrations require recovery snapshots', async () => {
  for (const scenario of ['schema', 'history', 'version', 'config']) {
    const dir = disposable();
    try {
      assert.equal((await launch(dir)).ok, true);
      if (scenario === 'history') rmSync(join(dir, 'queue-history.db'));
      else if (scenario === 'config') writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: {}, settings: {
        referenceDeltaOutcomeLedger: { 'prompt:42': { outcome: 'processed', terminal: true, promptNumber: '42' } },
      } }));
      else {
        const db = raw(dir);
        if (scenario === 'version') db.pragma('user_version = 0');
        else db.exec('DROP INDEX idx_prompts_status_created');
        db.close();
      }
      assert.equal(probe(dir).required, true, scenario);
      const result = await launch(dir);
      assert.equal(result.ok, true, `${scenario}: ${result.error}`);
      assert.equal(result.snapshots, 2, scenario);
      assert.equal(result.stages[0].name, 'snapshot-complete');
      assert.equal(probe(dir).required, false, scenario);
    } finally { removeFixture(dir); }
  }
});

test('a swallowed legacy migration failure cannot certify current state', async () => {
  const dir = disposable();
  try {
    assert.equal((await launch(dir)).ok, true);
    const db = raw(dir);
    db.exec('DROP INDEX idx_prompts_status_created');
    db.close();
    const deferred = await launch(dir, 'defer-audit');
    assert.equal(deferred.ok, true, deferred.error);
    assert.equal(probe(dir).required, true);
    const retried = await launch(dir);
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.snapshots, 3);
    assert.equal(probe(dir).required, false);
  } finally { removeFixture(dir); }
});

test('WAL evidence is snapshotted before an interrupted upgrade and paired restore enables retry', async () => {
  const dir = disposable();
  let db;
  try {
    assert.equal((await launch(dir)).ok, true);
    db = raw(dir);
    db.pragma('wal_autocheckpoint = 0');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('user_version = 0');
    db.prepare('INSERT INTO api_usage(ts,call_type,project,prompt_tokens) VALUES (?,?,?,?)').run(1, 'startup-fixture', 'retained', 41);
    assert.ok(statSync(join(dir, 'queue.db-wal')).size > 0);
    const failed = await launch(dir, 'fail:updated-at-trigger-dropped');
    assert.equal(failed.ok, false);
    assert.match(failed.error, /injected/);
    const snapshot = listOrbitDataSnapshots(null, dir).find(s => s.manifest.migration?.state === 'migration_failed');
    assert.ok(snapshot);
    const backup = raw(snapshot.directory);
    assert.equal(backup.prepare("SELECT prompt_tokens FROM api_usage WHERE call_type='startup-fixture'").get().prompt_tokens, 41);
    backup.close();
    assert.match((await launch(dir)).error, /Unresolved queue migration/);
    db.close(); db = null;
    assert.equal((await restoreOrbitDataFromSnapshot({ snapshotDirectory: snapshot.directory, orbitDir: dir })).ok, true);
    assert.equal((await launch(dir)).ok, true);
    assert.equal((await launch(dir, 'current')).ok, true);
  } finally { db?.close(); removeFixture(dir); }
});

test('read-only preflight creates no missing database and refuses a newer store without mutation', async () => {
  const dir = disposable();
  try {
    assert.equal(probe(dir).required, true);
    assert.throws(() => statSync(join(dir, 'queue.db')), /ENOENT/);
    assert.equal((await launch(dir)).ok, true);
    const db = raw(dir, 'queue-history.db');
    db.pragma(`user_version = ${QUEUE_INITIALIZATION_VERSION + 1}`); db.close();
    const count = listOrbitDataSnapshots(null, dir).length;
    assert.match((await launch(dir)).error, /newer than this runtime/);
    assert.equal(listOrbitDataSnapshots(null, dir).length, count);
  } finally { removeFixture(dir); }
});

test('real HTTP readiness, cap, retry generations and maintenance settle without a false paint mark', async () => {
  for (let round = 0; round < 12; round++) {
    const fake = clock();
    const gate = new BootReadinessGate({ bootId: `boot-${round}`, ...fake });
    const lifecycle = createStartupLifecycle({ generation: gate.bootId, launchEpochMs: 0, now: fake.now });
    lifecycle.bindBootReadinessGate(gate);
    const app = createBindFirstApp(express, { getStartupSnapshot: lifecycle.snapshot });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      lifecycle.markBootstrapListening();
      assert.equal((await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json()).ready, false);
      lifecycle.markEssentialReadiness();
      nav(gate, 'failed-document');
      let runs = 0; let active = 0; let maxActive = 0;
      const tasks = Array.from({ length: 24 }, (_, id) => gate.request(`repair-${id}`, async () => {
        active++; maxActive = Math.max(maxActive, active); await flush(); runs++; active--;
      }));
      fake.advance(BOOT_READINESS_CAP_MS);
      await gate.whenOpen(); await flush();
      assert.equal(runs, 0);
      assert.equal(lifecycle.snapshot().marks['dashboard-ready'], null);
      assert.equal(gate.signalPaint({ bootId: 'old-boot', primary: true, navigationId: 'failed-document' }), false);
      nav(gate, 'replacement-document');
      assert.equal(paint(gate, 'failed-document'), false);
      assert.equal(paint(gate, 'replacement-document'), true);
      assert.equal(paint(gate, 'replacement-document'), false);
      await Promise.all(tasks); await gate.whenIdle();
      assert.equal(runs, 24); assert.ok(maxActive <= 3);
      assert.equal(lifecycle.snapshot().marks['dashboard-ready'], BOOT_READINESS_CAP_MS);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});

test('headless and terminal navigation failure release repair without inventing paint', async () => {
  for (const mode of ['headless', 'respawn', 'failure']) {
    const fake = clock();
    const gate = new BootReadinessGate({ bootId: mode, ...fake, headless: mode === 'headless', respawn: mode === 'respawn' });
    const lifecycle = createStartupLifecycle({ launchEpochMs: 0, now: fake.now });
    lifecycle.bindBootReadinessGate(gate);
    let runs = 0;
    const pending = gate.request('repair', () => { runs++; });
    if (mode === 'failure') {
      nav(gate);
      assert.equal(gate.signalNavigationFailed({ bootId: mode, primary: true, navigationId: 'old' }), false);
      gate.signalNavigationFailed({ bootId: mode, primary: true, navigationId: 'primary' });
    } else fake.advance(mode === 'headless' ? BOOT_HEADLESS_CAP_MS : gate.respawnCapMs);
    await pending; await gate.whenIdle();
    assert.equal(runs, 1);
    assert.equal(lifecycle.snapshot().marks['dashboard-ready'], null);
  }
});

test('the actual deferred server wrapper cannot wait for its own gate task', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const wrapper = source.slice(source.indexOf('function runAfterDashboardIdle('), source.indexOf('function runIndependentRepairTask('));
  const gate = new BootReadinessGate({ bootId: 'wrapper' });
  nav(gate);
  const errors = [];
  const context = vm.createContext({ _deferredStartupLabels: new Set(), _dashboardReadyPromise: gate.whenMaintenanceReady(),
    _bootReadinessGate: gate, setTimeout, runOutsideBootIoContext, runDeferredStartupTask,
    _eventLoopHealthSnapshot: () => ({ status: 'healthy' }), log: line => errors.push(line) });
  vm.runInContext(wrapper, context);
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  let runs = 0;
  context.runAfterDashboardIdle('fixture', () => { runs++; resolveDone(); }, { initialDelayMs: 0 });
  context.runAfterDashboardIdle('fixture', () => { runs++; }, { initialDelayMs: 0 });
  gate.open('cap'); await flush();
  assert.equal(runs, 0);
  paint(gate);
  const guard = setTimeout(() => resolveDone('deadlocked'), 1_000);
  try { assert.notEqual(await done, 'deadlocked'); } finally { clearTimeout(guard); }
  await gate.whenIdle();
  assert.equal(runs, 1);
  assert.ok(errors.every(line => !/timed out/.test(line)));
});

test('existing archive scheduler and child make eventual progress after delayed readiness', async () => {
  const dir = disposable();
  let scheduler;
  try {
    assert.equal((await launch(dir)).ok, true);
    const db = raw(dir);
    const insert = db.prepare('INSERT INTO api_usage(ts,call_type,project,prompt_tokens) VALUES (?,?,?,?)');
    db.transaction(() => { for (let id = 0; id < 17; id++) insert.run(1, 'startup-retention-fixture', 'retained', id); })();
    db.close();
    const fake = clock();
    const gate = new BootReadinessGate({ bootId: 'archive', ...fake });
    nav(gate);
    let slices = 0;
    let resolveDone, rejectDone;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    scheduler = createPromptArchiveScheduler({
      requestRun: (name, task) => gate.request(name, task),
      runSlice: async () => {
        slices++;
        try {
          const result = await runPromptArchiveOffThread({ storageMaintenance: true, batchSize: 5, maxBatches: 2, compact: false }, { dbPath: join(dir, 'queue.db') });
          if (!result.hasMore) resolveDone();
          return result;
        } catch (error) { rejectDone(error); throw error; }
      },
      log: message => { if (/failed/.test(message)) rejectDone(new Error(message)); },
    });
    scheduler.start(); fake.advance(BOOT_READINESS_CAP_MS); await flush();
    assert.equal(slices, 0);
    paint(gate);
    await done; scheduler.stop(); await gate.whenIdle();
    assert.ok(slices > 1, 'backlog must release and re-enter the existing admission lane');
    const history = raw(dir, 'queue-history.db');
    assert.equal(history.prepare("SELECT COUNT(*) AS n FROM api_usage WHERE call_type='startup-retention-fixture'").get().n, 17);
    history.close();
    assert.equal((await launch(dir, 'current')).ok, true, 'retention-added indexes do not invalidate the migration receipt');
  } finally { scheduler?.stop(); removeFixture(dir); }
});

test('Electron class recovery requires the current navigation and two completed animation frames', async () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const source = main.slice(main.indexOf('async function _mainWindowHasDashboardClass('), main.indexOf('async function _revealIfDashboardReadyClass('));
  let frames = 0;
  let loadedNavigation = 'new';
  const page = vm.createContext({ URL, location: { href: 'http://127.0.0.1:4853/?_t=new' },
    requestAnimationFrame(fn) { frames++; queueMicrotask(fn); },
    document: { body: { classList: { contains: () => true } }, getElementById: () => ({}) } });
  const context = vm.createContext({ _primaryDashboardNavigationId: 'new', orbitStartupLog() {},
    win: { isDestroyed: () => false, webContents: { isDestroyed: () => false,
      getURL: () => `http://127.0.0.1:4853/?_t=${loadedNavigation}`,
      executeJavaScript(code) { page.location.href = `http://127.0.0.1:4853/?_t=${loadedNavigation}`; return vm.runInContext(code, page); },
    } } });
  vm.runInContext(source, context);
  assert.equal(await context._mainWindowHasDashboardClass('dashboard-ready'), true);
  assert.equal(frames, 2);
  loadedNavigation = 'old';
  assert.equal(await context._mainWindowHasDashboardClass('dashboard-ready'), false);
});

test('Electron optional initialization runs only through its existing ready/idle retry', async () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const source = main.slice(main.indexOf('function _scheduleMemtraceAutoStartAfterDashboard('), main.indexOf('async function _stopMemtraceDaemon('));
  const timers = [];
  const order = [];
  const context = vm.createContext({
    _memtraceAutoStartFired: false, _memtraceDeferredAutoStartTimer: null, _memtraceEnabledAutoStartRequestedAt: null,
    _dashboardReadyReceived: false, _memtraceExpectedStopInProgress: false, _updateActionInFlight: null,
    _memtraceStatus: {}, _memtraceAutoStartPromise: null,
    _memtraceStartBackoff: { isPaused: () => false, retryDelayMs: () => 1, failureCount: () => 0 }, _reapOrphanedMemtraceProcesses() {},
    MEMTRACE_AUTO_START_IDLE_DELAY_MS: 1,
    setTimeout(fn) { timers.push(fn); return timers.length; }, setImmediate,
    orbitStartupLog() {}, _setMemtraceWaitingForIdleStatus() {}, _pushMemtraceStatus() {},
    _readMemtraceEnabledState: async () => true, shouldScheduleMemtraceAutoStartRetry: () => true,
    _probeServerIdleForBackgroundWork: async () => true, _shouldBypassMemtraceIdleGate: () => ({}),
    _initializeMemtraceIntegrationAfterAuth: async () => { order.push('initialize'); },
    _preflightMemtraceDaemonBeforeSpawn: async () => { order.push('preflight'); return { action: 'attached' }; },
  });
  vm.runInContext(source, context);
  context._scheduleMemtraceAutoStartAfterDashboard('test');
  timers.shift()(); await flush(); assert.deepEqual(order, []);
  context._dashboardReadyReceived = true;
  timers.shift()(); await flush(); assert.deepEqual(order, ['initialize', 'preflight']);
  const cold = main.slice(main.indexOf('if (startupAuth.jwtValid && startupAuth.token)'), main.indexOf('// Local dashboard navigation is independent'));
  assert.doesNotMatch(cold, /await _initializeMemtraceIntegrationAfterAuth/);
});

test('replacement server replay retains only the current trusted navigation generation', () => {
  const source = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const _bootReadinessSignals ='), source.indexOf('export function unexpectedServerRestartDelay'));
  const sent = [];
  const context = vm.createContext({ _child: { connected: true, send: payload => sent.push(payload.payload) }, srvLog() {} });
  vm.runInContext(code, context);
  context.rememberBootReadinessSignal({ trigger: 'navigation-start', navigationId: 'old' });
  context.rememberBootReadinessSignal({ trigger: 'paint-signal', navigationId: 'old' });
  context.rememberBootReadinessSignal({ trigger: 'navigation-start', navigationId: 'new' });
  context.rememberBootReadinessSignal({ trigger: 'navigation-failed', navigationId: 'new' });
  context.replayBootReadinessSignalsForCurrentChild();
  assert.deepEqual(sent.map(signal => [signal.trigger, signal.navigationId]), [['navigation-start', 'new'], ['navigation-failed', 'new']]);
});

function evidenceDigest(dir) {
  const hash = createHash('sha256');
  const counts = {};
  for (const file of ['queue.db', 'queue-history.db']) {
    const db = raw(dir, file);
    try {
      for (const table of ['prompts', 'prompts_archive', 'api_usage', 'prompt_run_ledger', 'prompt_terminal_records', 'prompt_completion_evidence']) {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
        let count = 0;
        for (const row of db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).iterate()) { hash.update(JSON.stringify(row)); count++; }
        counts[`${file}:${table}`] = count;
      }
    } finally { db.close(); }
  }
  return { hash: hash.digest('hex'), counts };
}

test('retained production-volume fixture: repeated launches preserve full outcomes, dependencies and history', {
  skip: !process.env.ORBIT_STARTUP_STRESS_DIR && 'Set ORBIT_STARTUP_STRESS_DIR to an initialized disposable retained-data fixture; small tests do not replace this check.',
}, async () => {
  const dir = resolve(process.env.ORBIT_STARTUP_STRESS_DIR);
  const inside = relative(scratch, dir);
  assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside), 'only a disposable workspace fixture is authorized');
  const bytes = ['queue.db', 'queue-history.db'].reduce((n, file) => n + statSync(join(dir, file)).size, 0);
  assert.ok(bytes >= 1_900_000_000, `fixture too small: ${bytes}`);
  const before = evidenceDigest(dir);
  const snapshots = listOrbitDataSnapshots(null, dir).length;
  const durations = [];
  for (let index = 0; index < 4; index++) {
    const result = await launch(dir, 'current');
    assert.equal(result.ok, true, result.error);
    assert.equal(result.snapshots, snapshots);
    durations.push(result.initMs);
  }
  assert.deepEqual(evidenceDigest(dir), before);
  console.log(JSON.stringify({ workload: 'retained-queue-history', bytes, counts: before.counts, candidateInitMs: durations,
    fullEvidenceDigestPreserved: true, snapshotsAdded: 0 }));
});
