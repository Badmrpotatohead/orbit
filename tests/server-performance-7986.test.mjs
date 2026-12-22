import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { buildApiUsageSummary, _summarizeUserApiUsageForSettings, _summarizeApiUsage } from '../src/api-usage-summary.js';
import { normalizeImportGitRemote } from '../src/import-existing-clone.js';
import { GIT_EVIDENCE_CLASSES, createGitObservationCache } from '../src/git-observation-cache.js';
import { ensureCompletionMutationBackupOffThread, resetCompletionBackupGuardForTests } from '../src/completion-registration.js';

const relaySource = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
function relayFunctions(globals) {
  const origins = relaySource.slice(relaySource.indexOf('async function _getProjectList('), relaySource.indexOf('// Cross-Node Project Import — git-info request/respond'));
  const resolve = relaySource.slice(relaySource.indexOf('async function _acceptIncomingMovedPrompt('), relaySource.indexOf('function settleApproval('));
  return vm.runInNewContext(`${origins}\n${resolve}\n({ list: _getProjectList, resolve: _resolveIncomingMovedProject, accept: _acceptIncomingMovedPrompt })`, {
    normalizeImportGitRemote, GIT_EVIDENCE_CLASSES, normalizeGitPublishPolicy: () => ({}), log() {}, ...globals,
  });
}

test('44 project reconnects share observations without blocking timers; moves request fresh origins', async () => {
  const projects = Object.fromEntries(Array.from({ length: 44 }, (_, i) => [`p${i}`, { path: `/repo/${i}` }]));
  let reads = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const cache = createGitObservationCache();
  const fresh = [];
  const api = relayFunctions({ loadConfig: () => ({ projects }), observeGitRead: d => {
    fresh.push(d.maxAgeMs);
    return cache.observe({ ...d, operation: 'remote', repositoryIdentity: d.cwd, worktreeScope: 'repository' }, async () => {
      reads++;
      await blocked;
      return { status: 0, stdout: `https://github.com/org/${d.cwd.split('/').at(-1)}.git` };
    });
  }});
  const first = api.list();
  const second = api.list();
  let ticked = false;
  await new Promise(resolve => setImmediate(() => { ticked = true; resolve(); }));
  assert.equal(ticked, true);
  assert.equal(reads, 44);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.length, 44);
  assert.deepEqual(a, b);
  await api.list();
  assert.equal(reads, 44, 'reconnect reuses the existing observation cache');
  await api.resolve('elsewhere', { projectRemote: 'https://github.com/org/7', numberingProject: 'origin' });
  assert.ok(fresh.slice(-44).every(value => value === 0));
});

test('failed origins remain unavailable; ambiguous and expired moves cannot enqueue', async () => {
  let queued = 0;
  const projects = { a: { path: '/a' }, b: { path: '/b' } };
  const api = relayFunctions({ loadConfig: () => ({ projects }), enqueueRelayMovedPrompt: () => { queued++; }, observeGitRead: async () => ({ value: { status: 0, stdout: 'https://github.com/org/same.git' } }) });
  assert.equal((await api.resolve('a', { projectRemote: 'https://github.com/org/same' })).ok, false);
  assert.equal((await api.accept({}, 'a', '', {}, { expiresAt: '2000-01-01' })).status, 'rejected');
  assert.equal(queued, 0);
  const failed = relayFunctions({ loadConfig: () => ({ projects }), observeGitRead: async () => { throw new Error('offline'); } });
  assert.ok((await failed.list()).every(row => row.remote === null));
});

test('retired sockets cannot identify or replay after asynchronous discovery', async () => {
  const begin = relaySource.indexOf('    void _getProjectList().then(projects => {');
  const end = relaySource.indexOf("  ws.on('message'", begin);
  const source = relaySource.slice(begin, end).replace(/\s*\}\);\s*$/, '');
  for (const retired of [true, false]) {
    let complete;
    const discovery = new Promise(resolve => { complete = resolve; });
    let current = true;
    const sent = [];
    let recovered = 0;
    vm.runInNewContext(source, {
      _getProjectList: () => discovery,
      _connectionLifecycle: { isCurrent: () => current }, attempt: { state: 'open' },
      ws: { readyState: 1, send: data => sent.push(JSON.parse(data)) }, WebSocket: { OPEN: 1 },
      log() {}, process: { platform: 'test' }, nodeName: 'test', nodeId: 'id', subdomain: null,
      RELAY_BOOT_ID: 'boot', nodeMetadata: {}, _recoverInFlightRelaySessions: () => { recovered++; },
      _retireRelaySocket: () => assert.fail('unexpected identification failure'),
    });
    if (retired) current = false;
    complete([{ name: 'project' }]);
    await discovery;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, retired ? 0 : 1);
    assert.equal(recovered, retired ? 0 : 1);
  }
});

test('moves resolve a fresh remote to the local slug, but expire while waiting without enqueueing', async () => {
  for (const expiresDuringLookup of [false, true]) {
    let now = 1_000;
    let queued = null;
    const api = relayFunctions({
      Date: { parse: Date.parse, now: () => now },
      loadConfig: () => ({ projects: { receiver: { path: '/receiver' } } }),
      observeGitRead: async () => {
        await new Promise(resolve => setImmediate(resolve));
        if (expiresDuringLookup) now = 3_000;
        return { value: { status: 0, stdout: 'https://github.com/org/repo.git' } };
      },
      enqueueRelayMovedPrompt: (...args) => { queued = args; return { id: 42, promptNumber: '7890' }; },
    });
    const result = await api.accept({}, 'sender', 'task', {}, {
      projectRemote: 'https://github.com/org/repo', numberingProject: 'sender', expiresAt: '1970-01-01T00:00:02Z',
    });
    if (expiresDuringLookup) { assert.equal(result.status, 'rejected'); assert.equal(queued, null); }
    else { assert.equal(result.status, 'queued'); assert.equal(queued[0], 'receiver'); assert.equal(queued[2].numberingProject, 'sender'); }
  }
});

test('concurrent completion backups share one verified WAL snapshot and failed backups can retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-completion-backup-7986-'));
  const db = new Database(join(root, 'queue.db'));
  try {
    resetCompletionBackupGuardForTests();
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES (\'committed in WAL\')');
    const backupDir = join(root, 'backups');
    let ticks = 0;
    const heartbeat = setInterval(() => { ticks++; }, 5);
    let results;
    try { results = await Promise.all(Array.from({ length: 8 }, () => ensureCompletionMutationBackupOffThread(db, { backupDir }))); }
    finally { clearInterval(heartbeat); }
    assert.equal(new Set(results).size, 1);
    assert.equal(readdirSync(backupDir).filter(name => name.startsWith('queue.db.completion-') && name.endsWith('.bak')).length, 1);
    assert.ok(ticks > 0, 'backup does not occupy the request loop');
    const copy = new Database(results[0], { readonly: true });
    try {
      assert.equal(copy.prepare('SELECT value FROM evidence').get().value, 'committed in WAL');
      assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
    } finally { copy.close(); }
    const unavailable = join(root, 'blocked-backups');
    writeFileSync(unavailable, 'not a directory');
    await assert.rejects(ensureCompletionMutationBackupOffThread(db, { backupDir: unavailable }), /failed verification/);
    rmSync(unavailable);
    assert.ok(await ensureCompletionMutationBackupOffThread(db, { backupDir: unavailable }));
  } finally { db.close(); resetCompletionBackupGuardForTests(); rmSync(root, { recursive: true, force: true }); }
});

function fixture(db) {
  db.exec(`CREATE TABLE api_usage (ts INTEGER, provider TEXT, model TEXT, call_type TEXT, agent TEXT,
    billing_source TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_input_tokens INTEGER,
    cost_usd REAL, imputed_usd REAL, usage_source TEXT)`);
  const rows = [
    [100, 'openai', 'gpt-test', 'apollo-review', 'a', 'byok', 100, 30, 20, 0.4, 0.5, 'reported'],
    [200, 'anthropic', 'claude-test', 'work', 'b', 'subscription', 1000, 200, 0, 0, 0.7, 'reported'],
    [300, 'openai', 'gpt-test', 'qa-check', 'a', 'sivants', 500, 60, 0, 0.2, 0.3, 'unsupported_estimation'],
    [400, 'openai', 'gpt-test', 'work', 'a', 'local', 100, 20, 0, 0, 0.1, 'reported'],
  ];
  const insert = db.prepare('INSERT INTO api_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(...row);
  return insert;
}
const stable = value => { const result = structuredClone(value); delete result.generated_at; return result; };

test('streaming summaries preserve totals, billing filters, unsupported estimates and previous periods', () => {
  const db = new Database(':memory:');
  fixture(db);
  try {
    const rows = db.prepare('SELECT * FROM api_usage ORDER BY ts').all().map(row => ({ ...row,
      prompt_tokens: row.usage_source === 'unsupported_estimation' ? null : row.prompt_tokens,
      completion_tokens: row.usage_source === 'unsupported_estimation' ? null : row.completion_tokens,
      cache_read_input_tokens: row.usage_source === 'unsupported_estimation' ? null : row.cache_read_input_tokens,
    }));
    for (const source of [null, 'byok', 'background']) {
      const filtered = rows.filter(row => !source || (source === 'byok' ? row.billing_source === 'byok' : row.billing_source !== 'byok'));
      const input = { since: 0, until: 500, days: 1, pricing: {}, source, settings: true };
      assert.deepEqual(stable(buildApiUsageSummary(db, input)), stable(_summarizeUserApiUsageForSettings(filtered, {}, 1, 0, 500, null, 500)));
    }
    const input = { since: 250, until: 500, prevSince: 0, days: 1, pricing: {} };
    assert.deepEqual(stable(buildApiUsageSummary(db, input)), stable(_summarizeApiUsage(rows.slice(2), {}, 1, 250, 500, rows.slice(0, 2), null, 500)));
  } finally { db.close(); }
});

test('existing database worker summarizes representative history while the request loop remains responsive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-perf-7986-'));
  const dbPath = join(root, 'queue.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, created_at TEXT)');
  const insert = fixture(db);
  // Production measured 47,608 rows in one week. Exercise more than that,
  // returning summary groups only, over repeated worker requests.
  db.transaction(() => { for (let i = 0; i < 50_000; i++) insert.run(100+i, 'openai', 'gpt-test', 'work', 'a', 'byok', 100, 20, 0, 0.1, 0.1, 'reported'); })();
  db.close();
  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), { workerData: { dbPath, orbitDir: root }, execArgv: [] });
  let ticks = 0;
  const heartbeat = setInterval(() => { ticks++; }, 5);
  try {
    for (let id = 1; id <= 3; id++) {
      const before = ticks;
      const result = await new Promise((resolve, reject) => {
        const error = err => reject(err);
        worker.once('error', error);
        worker.once('message', message => { worker.off('error', error); message.error ? reject(new Error(message.error.message)) : resolve(message.result); });
        worker.postMessage({ id, op: 'api-usage-summary', input: { since: 0, until: 100_000, days: 7, pricing: {}, settings: true } });
      });
      assert.equal(result.summary.totals.calls, 50_004);
      assert.ok(ticks > before, 'main loop services timers while usage history is summarized');
      assert.ok(JSON.stringify(result).length < 10_000, 'raw usage records never cross the worker boundary');
    }
  } finally { clearInterval(heartbeat); await worker.terminate(); rmSync(root, { recursive: true, force: true }); }
});
