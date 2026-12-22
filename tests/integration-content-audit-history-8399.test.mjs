import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { ensureHistoryTable, installQueueHistoryReads } from '../src/queue-history.js';
import { runIntegrationContentAudit } from '../src/integration-content-audit.js';

function fixture(t) {
  const scratch = join(process.cwd(), '.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'content-8399-'));
  const db = new Database(join(root, 'queue.db'));
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT,
    verdict TEXT, completed_at TEXT, reported_commit_hash TEXT,
    commit_verified_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, integration_content_state TEXT,
    integration_content_checked_at TEXT, integration_content_target_ref TEXT,
    integration_content_target_hash TEXT, integration_content_input_hash TEXT,
    integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT);`);
  db.exec(db.prepare("SELECT sql FROM sqlite_schema WHERE name='prompts'").get().sql.replace('prompts', 'prompts_archive'));
  const cold = new Database(join(root, 'queue-history.db'));
  for (const table of ['prompts', 'prompts_archive']) ensureHistoryTable(db, cold, table);
  cold.close();
  installQueueHistoryReads(db);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  let head = 'a'.repeat(40);
  let mode = 'undetermined';
  const calls = [];
  const runGit = async (_cwd, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return { status: 0, stdout: head };
    if (args[0] === 'show') return mode === 'merged'
      ? { status: 0, stdout: '' } : { status: 1, stderr: 'missing object' };
    return { status: 0, stdout: '' };
  };
  const row = (id, table = 'queue_history.prompts_archive', hash = 'b'.repeat(40)) => db.prepare(`INSERT INTO ${table}
    (id,project,status,verdict,completed_at,reported_commit_hash)
    VALUES (?,'orbit','completed','shipped','2026-09-03',?)`).run(id, hash);
  const projects = { orbit: { path: root, canonicalBranch: 'master' } };
  const audit = options => runIntegrationContentAudit({ db, projects, runGit, project: 'orbit', checkTargets: true, ...options });
  return { db, row, audit, projects, runGit, calls,
    head: value => { head = value; }, mode: value => { mode = value; } };
}

function server(f) {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  const _integrationContentRequests = new Map();');
  const end = source.indexOf('\n  addProjectionInvalidationListener', start);
  const queued = [], batches = [], events = [], logs = [];
  const context = vm.createContext({
    Map, Set, Number, String, Math, setTimeout, config: { projects: f.projects },
    getDb: () => f.db, getLiveProjects: () => f.projects,
    runIntegrationContentAudit: async options => {
      const result = await runIntegrationContentAudit({ ...options, runGit: f.runGit });
      batches.push(result); return result;
    },
    _ioGovernor: { run: (_key, run) => run() }, BACKGROUND_MAINTENANCE_IO_LANE: 'background-maintenance',
    enqueueBackgroundRepositoryMaintenance: (_key, run) => { queued.push(run); return true; },
    notifyQueueMutation: () => events.push('mutation'),
    _completionsResponseCache: { bump: () => events.push('cache') },
    _projectionDeltaRuntime: { invalidate: () => events.push('projection') },
    broadcastDeployEvent: () => events.push('broadcast'), log: line => logs.push(line), app: {},
  });
  vm.runInContext(source.slice(start, end), context);
  return { queued, batches, events, logs, schedule: context.app._scheduleIntegrationContentAudit };
}

test('merged history evidence is persisted and not re-audited; hot shadows remain authoritative', async t => {
  const f = fixture(t);
  f.mode('merged');
  f.row(1); f.row(2, 'main.prompts');
  f.row(3); f.row(3, 'main.prompts_archive');
  const before = f.db.prepare('SELECT id,status,verdict FROM prompts_archive ORDER BY id').all();
  const first = await f.audit();
  assert.equal(first.results.length, 3);
  assert.ok(first.results.every(r => r.persisted && r.stateChanged && r.state === 'merged'));
  assert.equal(f.db.prepare('SELECT integration_content_state AS state FROM queue_history.prompts_archive WHERE id=1').get().state, 'merged');
  assert.equal(f.db.prepare('SELECT integration_content_state AS state FROM queue_history.prompts_archive WHERE id=3').get().state, null);
  f.head('c'.repeat(40));
  const idle = await f.audit();
  assert.equal(idle.results.length, 0);
  assert.equal(idle.spawns.total, 0);
  assert.deepEqual(f.db.prepare('SELECT id,status,verdict FROM prompts_archive ORDER BY id').all(), before);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM main.prompts').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM queue_history.prompts_archive').get().n, 2);
});

test('undetermined history rows retry only on changed input or target, including an unavailable target', async t => {
  const f = fixture(t); f.row(1);
  assert.equal((await f.audit()).results[0].state, 'undetermined');
  assert.equal((await f.audit()).results.length, 0);
  f.db.prepare('UPDATE queue_history.prompts_archive SET reported_commit_hash=? WHERE id=1').run('d'.repeat(40));
  assert.equal((await f.audit()).results.length, 1);
  assert.equal((await f.audit()).results.length, 0);
  f.db.exec("UPDATE queue_history.prompts_archive SET integration_content_next_retry_at='2000-01-01'");
  f.head('e'.repeat(40));
  assert.equal((await f.audit()).results.length, 1);
  assert.equal((await f.audit()).results.length, 0);
  f.db.exec("UPDATE queue_history.prompts_archive SET integration_content_next_retry_at='2000-01-01'");
  f.head('');
  assert.equal((await f.audit()).results.length, 1);
  assert.equal((await f.audit()).results.length, 0);
});

test('a 61-row forced drain terminates, checks each row once and a no-change pass emits nothing', async t => {
  const f = fixture(t);
  for (let id = 1; id <= 61; id++) f.row(id, id % 2 ? 'queue_history.prompts_archive' : 'main.prompts');
  const s = server(f);
  const ids = Array.from({ length: 61 }, (_, i) => i + 1);
  s.schedule('orbit', { rowIds: ids, force: true, checkTargets: true });
  while (s.queued.length && s.batches.length < 5) await s.queued.shift()();
  assert.equal(s.queued.length, 0);
  assert.deepEqual(s.batches.map(b => b.results.length), [25, 25, 11]);
  assert.equal(new Set(s.batches.flatMap(b => b.results.map(r => r.queueRowId))).size, 61);
  assert.equal(s.events.filter(e => e === 'broadcast').length, 3);
  s.events.length = 0;
  s.schedule('orbit', { rowIds: [1], force: true });
  await s.queued.shift()();
  assert.equal(s.batches.at(-1).results[0].persisted, true);
  assert.deepEqual(s.events, []);
  assert.ok(f.db.prepare('SELECT integration_content_attempts AS n FROM prompts_archive WHERE id=1').get().n >= 2);
  s.schedule('orbit', { checkTargets: true });
  await s.queued.shift()();
  assert.equal(s.batches.at(-1).results.length, 0);
  assert.deepEqual(s.events, []);
  assert.match(s.logs.at(-1), /gitSpawns=0 skippedBackoff=61 skippedParked=0 skippedPaths=0/);
  // A changed target refreshes evidence without publishing an unchanged state.
  f.db.exec("UPDATE queue_history.prompts_archive SET integration_content_next_retry_at='2000-01-01' WHERE id=1");
  f.head('f'.repeat(40));
  s.schedule('orbit', { rowIds: [1], checkTargets: true });
  await s.queued.shift()();
  assert.equal(s.batches.at(-1).results[0].persisted, true);
  assert.deepEqual(s.events, []);
});

test('archived retry attempts and parking persist in history, not a hot shadow', async t => {
  const f = fixture(t); f.row(1);
  for (let i = 0; i < 5; i++) await f.audit({ force: true });
  const row = f.db.prepare('SELECT * FROM queue_history.prompts_archive WHERE id=1').get();
  assert.equal(row.integration_content_attempts, 5);
  assert.equal(row.integration_content_undetermined_attempts, 5);
  assert.ok(row.integration_content_parked_at);
  f.head('c'.repeat(40));
  assert.equal((await f.audit()).skipped.parked, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM main.prompts_archive').get().n, 0);
});

test('an unscoped backfill and the existing merged backstop both exhaust their bounded remainder', async t => {
  const f = fixture(t);
  for (let id = 1; id <= 61; id++) f.row(id);
  const s = server(f);
  s.schedule('orbit', { checkTargets: true });
  while (s.queued.length && s.batches.length < 5) await s.queued.shift()();
  assert.equal(s.queued.length, 0);
  assert.deepEqual(s.batches.map(b => b.results.length), [25, 25, 11]);
  assert.equal(new Set(s.batches.flatMap(b => b.results.map(r => r.queueRowId))).size, 61);
  f.mode('merged');
  await f.audit({ force: true, limit: null });
  s.batches.length = 0; s.events.length = 0;
  s.schedule('orbit', { revertBackstopLimit: 50 });
  while (s.queued.length && s.batches.length < 5) await s.queued.shift()();
  assert.equal(s.queued.length, 0);
  assert.deepEqual(s.batches.map(b => b.results.length), [25, 25]);
  assert.equal(new Set(s.batches.flatMap(b => b.results.map(r => r.queueRowId))).size, 50);
  assert.deepEqual(s.events, []);
});
