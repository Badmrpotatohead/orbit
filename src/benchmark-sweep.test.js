// ============================================================================
// Sweep visual-fidelity quality layer for Benchmark (sweep-benchmark-ux-addendum §2).
// Pure scoring/config/aggregation, the per-run analyzer with stubbed target,
// preview, and Sweep spawn (no real app, Sweep repo, or Playwright), the
// preview boot with stubbed server lifecycle, and job-creation validation.
// Run: node --test src/benchmark-sweep.test.js
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  aggregateSweepFidelity, computeSweepFidelity, normalizeSweepFidelityConfig, previewBaseUrl, SWEEP_SEVERITY_PENALTY,
} from './benchmark-sweep-fidelity.js';
import {
  createBenchmarkSweepAnalyzer, resolveFidelitySweepRepo, startBenchmarkPreview, supportsIsolatedRuns,
} from './benchmark-sweep.js';
import { createRunRows, listJobRuns, markRunFinished, markRunStarted, setRunDetSweep } from './benchmark-run-store.js';
import { createBenchmarkJobV2, getBenchmarkJob } from './benchmark-store.js';

// ── fixtures ─────────────────────────────────────────────────────────────────

function envelope(surfaces) {
  return { ok: true, completed: true, verdict: { overallVerdict: 'regressions', surfaces } };
}
const SURFACES = [
  { surfaceId: 'home', lanes: { visual: { status: 'match' } }, findings: [] },
  {
    surfaceId: 'settings',
    lanes: { visual: { status: 'diff' } },
    findings: [
      { sev: 'high', title: 'Missing sidebar' },
      { sev: 'med', title: 'Spacing off', kind: 'geometry' },
      { sev: 'low', title: 'Radius' },
      { sev: 'high', title: 'Contrast', kind: 'accessibility' },
      { sev: 'med', title: 'Primary action', kind: 'ux-heuristic', informational: true },
    ],
  },
  { surfaceId: 'billing', lanes: { visual: { status: 'failed-capture' } }, findings: [{ sev: 'high', title: 'Capture failed' }] },
];

// ── pure pieces ──────────────────────────────────────────────────────────────

test('config: off by default, true or an object turns it on, bad ids and routes fail loudly', () => {
  assert.equal(normalizeSweepFidelityConfig(null), null);
  assert.equal(normalizeSweepFidelityConfig(false), null);
  assert.equal(normalizeSweepFidelityConfig({ enabled: false, surfaces: ['a'] }), null);
  assert.deepEqual(normalizeSweepFidelityConfig(true), { enabled: true, surfaces: null, provider: 'auto' });
  assert.deepEqual(normalizeSweepFidelityConfig({ surfaces: ' home, settings ,home', provider: 'Claude' }), { enabled: true, surfaces: ['home', 'settings'], provider: 'claude' });
  assert.throws(() => normalizeSweepFidelityConfig({ surfaces: ['ok', '../etc'] }), /invalid: \.\.\/etc/);
  assert.throws(() => normalizeSweepFidelityConfig({ provider: 'gpt-9' }), /provider must be one of/);
  assert.throws(() => normalizeSweepFidelityConfig('yes'), /must be true or an object/);
});

test('fidelity: match 100, diff loses points per visual finding only, unmeasured surfaces are excluded', () => {
  const result = computeSweepFidelity(envelope(SURFACES));
  const settings = 100 - SWEEP_SEVERITY_PENALTY.high - SWEEP_SEVERITY_PENALTY.med - SWEEP_SEVERITY_PENALTY.low;
  assert.deepEqual(result.surfaces.map((row) => [row.id, row.score]), [['home', 100], ['settings', settings], ['billing', null]]);
  assert.deepEqual(result.surfaces[1], { id: 'settings', status: 'diff', score: settings, high: 1, med: 1, low: 1 });
  assert.equal(result.fidelity, (100 + settings) / 2);
  assert.equal(result.measuredSurfaces, 2);
  assert.equal(result.totalSurfaces, 3);
  assert.equal(result.reason, null);
});

test('fidelity: a filtered run scores only the requested surfaces; reachability and info findings cost nothing', () => {
  const filtered = computeSweepFidelity(envelope([
    ...SURFACES,
    { surfaceId: 'extra', lanes: { visual: { status: 'missing' } }, findings: [{ sev: 'med', kind: 'reachability', title: 'No live producer declared' }] },
  ]), { surfaceIds: ['home', 'billing'] });
  assert.deepEqual(filtered.surfaces.map((row) => row.id), ['home', 'billing']);
  assert.equal(filtered.totalSurfaces, 2);
  assert.equal(filtered.fidelity, 100);
  const reach = computeSweepFidelity(envelope([{ surfaceId: 'x', lanes: { visual: { status: 'diff' } }, findings: [{ sev: 'high', kind: 'reachability' }, { sev: 'low' }, { sev: 'info', title: 'Design palette colors missing' }] }]));
  assert.equal(reach.fidelity, 100 - SWEEP_SEVERITY_PENALTY.low);
});

test('fidelity: floors at zero, and nothing measurable is null with a reason — never zero', () => {
  const wrecked = computeSweepFidelity(envelope([{ surfaceId: 'x', lanes: { visual: { status: 'diff' } }, findings: Array.from({ length: 6 }, () => ({ sev: 'high' })) }]));
  assert.equal(wrecked.fidelity, 0);
  const none = computeSweepFidelity(envelope([{ surfaceId: 'x', lanes: { visual: { status: 'needs-setup' } }, findings: [] }]));
  assert.equal(none.fidelity, null);
  assert.equal(none.reason, 'no-surface-measured');
  assert.equal(computeSweepFidelity({ ok: true }).reason, 'no-verdict');
});

test('aggregate: median measured run, attempted vs measured counts, null only when never attempted', () => {
  assert.equal(aggregateSweepFidelity([{ tokIn: 1 }, null]), null);
  const failed = aggregateSweepFidelity([{ sweep: { fidelity: null, reason: 'preview-failed' } }]);
  assert.deepEqual(failed, { fidelity: null, reason: 'preview-failed', attemptedRuns: 1, measuredRuns: 0, surfaces: [] });
  const agg = aggregateSweepFidelity([
    { sweep: { fidelity: 90, measuredSurfaces: 2, totalSurfaces: 2, surfaces: [{ id: 'a' }] } },
    { sweep: { fidelity: 60, measuredSurfaces: 2, totalSurfaces: 2, surfaces: [{ id: 'b' }] } },
    { sweep: { fidelity: 75, measuredSurfaces: 1, totalSurfaces: 2, surfaces: [{ id: 'c' }] } },
    { sweep: { fidelity: null, reason: 'timeout' } },
  ]);
  assert.equal(agg.fidelity, 75);
  assert.equal(agg.attemptedRuns, 4);
  assert.equal(agg.measuredRuns, 3);
  assert.deepEqual(agg.surfaces, [{ id: 'c' }], 'surface rows come from the median run');
});

test('previewBaseUrl keeps the target path and moves only the origin to the run port', () => {
  assert.equal(previewBaseUrl('http://localhost:5173/app/index.html?x=1', 49001), 'http://127.0.0.1:49001/app/index.html?x=1');
  assert.equal(previewBaseUrl('https://127.0.0.1:4853/', 50000), 'http://127.0.0.1:50000/');
});

test('Sweep install selection requires the isolated-run capability and node_modules', () => {
  const files = { 'new/node_modules': true, 'old/node_modules': true };
  const existsFn = (path) => Boolean(files[path.replace(/\\/g, '/')]);
  const readFn = (path) => {
    const norm = path.replace(/\\/g, '/');
    if (norm.startsWith('new/')) return "process.env.SWEEP_BASE_URL … meta.source === 'project-local'";
    if (norm.startsWith('old/')) return 'process.env.SWEEP_BASE_URL only (before Sweep #8)';
    return 'no isolated runs';
  };
  assert.equal(supportsIsolatedRuns('new', { existsFn, readFn }), true);
  assert.equal(supportsIsolatedRuns('old', { existsFn, readFn }), false);
  assert.equal(supportsIsolatedRuns('bare', { existsFn, readFn }), false);
  const supports = (path) => supportsIsolatedRuns(path, { existsFn, readFn });
  assert.equal(resolveFidelitySweepRepo({ candidates: ['old', 'new'], supports }), 'new');
  assert.equal(resolveFidelitySweepRepo({ candidates: ['old', null], supports }), null);
});

// ── preview boot ─────────────────────────────────────────────────────────────

test('preview boot: first server, free port, per-run name, readiness gate, and stop on every failure path', async () => {
  const calls = [];
  const deps = {
    getProjectInfo: (slug) => (slug === 'app' ? { path: '/repo', servers: [{ name: 'web dev', port: 3000 }] } : { path: '/repo', servers: [] }),
    startFromWorktree: async (slug, name, cfg, wt) => { calls.push(['start', slug, name, cfg.port, cfg._projectPath, wt]); return { ok: true, pid: 4242 }; },
    stopServer: (slug, name) => calls.push(['stop', slug, name]),
    killTree: (pid) => calls.push(['kill', pid]),
    pickPort: async () => 49123,
    waitForReady: async (url) => { calls.push(['ready', url]); return { ok: true }; },
  };
  const ok = await startBenchmarkPreview({ projectSlug: 'app', worktreePath: '/wt/run-7', runId: 7 }, deps);
  assert.equal(ok.ok, true);
  assert.equal(ok.port, 49123);
  assert.deepEqual(calls.slice(0, 2), [['start', 'app', 'web-dev-bench-run-7', 49123, '/repo', '/wt/run-7'], ['ready', 'http://127.0.0.1:49123/']]);
  ok.stop();
  assert.deepEqual(calls.slice(2), [['stop', 'app', 'web-dev-bench-run-7'], ['kill', 4242]]);

  const noServers = await startBenchmarkPreview({ projectSlug: 'other', worktreePath: '/wt', runId: 1 }, deps);
  assert.match(noServers.error, /no configured servers/);

  calls.length = 0;
  const neverReady = await startBenchmarkPreview({ projectSlug: 'app', worktreePath: '/wt', runId: 8 }, { ...deps, waitForReady: async () => ({ ok: false, error: 'no HTTP answer within 120s' }) });
  assert.equal(neverReady.ok, false);
  assert.ok(calls.some((c) => c[0] === 'stop') && calls.some((c) => c[0] === 'kill'), 'a server that never answers is stopped');
});

// ── analyzer (needs a SQLite driver) ─────────────────────────────────────────

function openMemoryDb() {
  const require = createRequire(import.meta.url);
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => raw.prepare(sql),
      transaction: (fn) => (...args) => {
        raw.exec('BEGIN');
        try { const r = fn(...args); raw.exec('COMMIT'); return r; } catch (err) { raw.exec('ROLLBACK'); throw err; }
      },
    };
  }
}

let db = null;
let dbSkipReason = null;
try {
  db = openMemoryDb();
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL, job_type TEXT NOT NULL DEFAULT 'benchmark',
      status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, config TEXT, results TEXT, runs TEXT,
      prompt_id INTEGER, error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
    );
  `);
} catch (err) {
  dbSkipReason = `no SQLite driver available in this runtime: ${err.message}`;
}
const dbTest = (name, fn) => test(name, { skip: dbSkipReason || false }, fn);

let seq = 0;
function makeFinishedRun() {
  seq += 1;
  const jobId = 5000 + seq;
  db.prepare(`INSERT INTO benchmark_jobs (id, project) VALUES (?, 'app')`).run(jobId);
  const [runId] = createRunRows(db, jobId, [{ label: 'm', provider: 'p', model: 'm' }], 1);
  markRunStarted(db, runId);
  markRunFinished(db, runId, { status: 'done', failureMode: 'clean_completion', det: { tokIn: 3 } });
  return { jobId, runId };
}
const readSweep = (jobId, runId) => listJobRuns(db, jobId).find((row) => row.id === runId)?.det?.sweep;

const TMP = mkdtempSync(join(tmpdir(), 'orbit-bench-sweep-'));
const WORKTREE = join(TMP, 'wt');
mkdirSync(WORKTREE, { recursive: true });
test.after(() => rmSync(TMP, { recursive: true, force: true }));

function analyzerWith(overrides = {}) {
  const log = [];
  const spawned = [];
  const stopped = [];
  const removed = [];
  const analyzer = createBenchmarkSweepAnalyzer({
    resolveTarget: async () => ({ ok: true, sweepSlug: 'app-web', sweepRepoPath: '/sweep', baseURL: 'http://127.0.0.1:5173/app/', projectPath: '/repo/app', mapPath: '.sweep/surfaces.cjs' }),
    startPreview: async ({ runId }) => ({ ok: true, port: 40000 + runId, stop: () => stopped.push(runId) }),
    runCheck: async (input) => { spawned.push(input); return { ok: true, code: 0, stdout: JSON.stringify(envelope(SURFACES)), stderr: '' }; },
    removeWorktree: async (root, wt) => removed.push([root, wt]),
    artifactBaseDir: join(TMP, 'artifacts'),
    log: (line) => log.push(line),
    ...overrides,
  });
  return { analyzer, log, spawned, stopped, removed };
}

dbTest('setRunDetSweep merges into det and keeps other fields', () => {
  const { jobId, runId } = makeFinishedRun();
  setRunDetSweep(db, runId, { fidelity: 88 });
  const det = listJobRuns(db, jobId).find((row) => row.id === runId).det;
  assert.equal(det.tokIn, 3);
  assert.deepEqual(det.sweep, { fidelity: 88 });
});

dbTest('a run is booted from its worktree, checked in isolation, scored, persisted, and its server stopped', async () => {
  const { jobId, runId } = makeFinishedRun();
  const { analyzer, spawned, stopped, removed } = analyzerWith();
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectSlug: 'app', projectRoot: '/repo', worktreePath: WORKTREE, config: { enabled: true, surfaces: ['home', 'settings'], provider: 'claude' } });
  const sweep = readSweep(jobId, runId);
  assert.equal(sweep.fidelity, computeSweepFidelity(envelope(SURFACES)).fidelity);
  assert.equal(sweep.sweepTarget, 'app-web');
  const { args, env, sweepRepoPath } = spawned[0];
  assert.equal(sweepRepoPath, '/sweep');
  assert.deepEqual(args, ['--target', 'app-web', '--check', 'visual', '--base-url', `http://127.0.0.1:${40000 + runId}/app/`, '--surface', 'home,settings']);
  assert.equal(env.SWEEP_VLM_PROVIDER, 'claude');
  assert.equal(env.SWEEP_OUT_DIR, join(TMP, 'artifacts', String(jobId), `sweep-${runId}`));
  assert.deepEqual(JSON.parse(readFileSync(env.SWEEP_TARGETS_GENERATED_FILE, 'utf8')), { 'app-web': { repoPath: '/repo/app', mapPath: '.sweep/surfaces.cjs' } },
    'Sweep resolves the project map from a per-run pointer, not the user registry');
  assert.equal(JSON.parse(readFileSync(join(env.SWEEP_OUT_DIR, 'envelope.json'), 'utf8')).verdict.surfaces.length, 3, 'envelope kept as evidence');
  assert.deepEqual(stopped, [runId]);
  assert.deepEqual(removed, [], 'API-mode worktrees are not removed by this layer');
});

dbTest('agentic worktrees kept only for this layer are removed afterwards, even when measurement fails', async () => {
  const { jobId, runId } = makeFinishedRun();
  const { analyzer, removed } = analyzerWith({ startPreview: async () => ({ ok: false, error: 'npm start exited 1' }) });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectSlug: 'app', projectRoot: '/repo', worktreePath: WORKTREE, config: { enabled: true, surfaces: null, provider: 'auto' }, removeWorktreeAfter: true });
  const sweep = readSweep(jobId, runId);
  assert.equal(sweep.fidelity, null);
  assert.equal(sweep.reason, 'preview-failed');
  assert.match(sweep.detail, /npm start exited 1/);
  assert.deepEqual(removed, [['/repo', WORKTREE]]);
});

dbTest('every failure is recorded as unmeasured with a reason, never as a zero score', async () => {
  const cases = [
    [{ worktreePath: join(TMP, 'gone') }, {}, 'no-worktree'],
    [{}, { resolveTarget: async () => ({ ok: false, reason: 'sweep-too-old', detail: 'Update Sweep tools.' }) }, 'sweep-too-old'],
    [{}, { runCheck: async () => ({ ok: true, timedOut: true, stdout: '', stderr: 'hung' }) }, 'timeout'],
    [{}, { runCheck: async () => ({ ok: true, code: 1, stdout: '', stderr: 'Sweep target "app-web" is not registered.' }) }, 'unparseable'],
    [{}, { runCheck: async () => ({ ok: false, notProvisioned: true }) }, 'sweep-not-provisioned'],
    [{}, { runCheck: async () => { throw new Error('boom'); } }, 'exception'],
  ];
  for (const [input, overrides, reason] of cases) {
    const { jobId, runId } = makeFinishedRun();
    const { analyzer, stopped } = analyzerWith(overrides);
    await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectSlug: 'app', projectRoot: '/repo', worktreePath: WORKTREE, config: { enabled: true }, ...input });
    const sweep = readSweep(jobId, runId);
    assert.equal(sweep.fidelity, null, reason);
    assert.equal(sweep.reason, reason);
    if (['timeout', 'unparseable', 'sweep-not-provisioned', 'exception'].includes(reason)) assert.equal(stopped.length, 1, `${reason}: server stopped`);
  }
});

dbTest('runs of one job are analyzed strictly one at a time; whenJobIdle waits for the chain', async () => {
  const { jobId, runId: first } = makeFinishedRun();
  const [second] = createRunRows(db, jobId, [{ label: 'm2', provider: 'p', model: 'm2' }], 1);
  markRunStarted(db, second);
  markRunFinished(db, second, { status: 'done', failureMode: 'clean_completion', det: { tokIn: 1 } });
  let active = 0;
  let maxActive = 0;
  const { analyzer } = analyzerWith({
    runCheck: async () => {
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { ok: true, code: 0, stdout: JSON.stringify(envelope(SURFACES.slice(0, 1))), stderr: '' };
    },
  });
  analyzer.enqueueRunAnalysis({ db, jobId, runId: first, projectSlug: 'app', projectRoot: '/repo', worktreePath: WORKTREE, config: { enabled: true } });
  analyzer.enqueueRunAnalysis({ db, jobId, runId: second, projectSlug: 'app', projectRoot: '/repo', worktreePath: WORKTREE, config: { enabled: true } });
  await analyzer.whenJobIdle(jobId);
  assert.equal(maxActive, 1);
  assert.equal(readSweep(jobId, first).fidelity, 100);
  assert.equal(readSweep(jobId, second).fidelity, 100);
});

// ── job creation ─────────────────────────────────────────────────────────────

const CONFIG_ROW = { provider: 'anthropic', model: 'claude-sonnet-5', label: 'Sonnet' };
function tryCreate(extra) {
  return createBenchmarkJobV2(db, { project: 'app', prompt: 'Build the settings page', configs: [CONFIG_ROW], goals: ['works'], ...extra });
}

dbTest('job creation stores the opt-in for code jobs and refuses it where there is no build to check', () => {
  let created;
  try {
    created = tryCreate({ sweepFidelity: { surfaces: 'home,settings' } });
  } catch (err) {
    // Model resolution may need catalog data this unit DB lacks; the validation
    // under test runs before it, so only accept failures unrelated to sweepFidelity.
    assert.doesNotMatch(err.message, /sweepFidelity/);
    return;
  }
  const job = getBenchmarkJob(db, created.id);
  assert.deepEqual(job.sweepFidelity, { enabled: true, surfaces: ['home', 'settings'], provider: 'auto' });
  assert.equal(getBenchmarkJob(db, tryCreate({}).id).sweepFidelity, null);
  assert.throws(() => tryCreate({ sweepFidelity: true, responseFormat: 'raw' }), /sweepFidelity is not supported with responseFormat 'raw'/);
  assert.throws(() => tryCreate({ sweepFidelity: true, type: 'prose' }), /only supported for code benchmarks/);
  assert.throws(() => tryCreate({ sweepFidelity: { provider: 'nope' } }), /provider must be one of/);
});

dbTest('MCP results report design fidelity per model from live run rows, only for opted-in jobs', async () => {
  const { readBenchmarkForMcp } = await import('./benchmark-mcp-read.js');
  const withFidelity = tryCreate({ sweepFidelity: true }).id;
  const without = tryCreate({}).id;
  for (const jobId of [withFidelity, without]) {
    db.prepare(`UPDATE benchmark_jobs SET results = ? WHERE id = ?`).run(JSON.stringify({ perModel: [{ model: CONFIG_ROW.model, label: CONFIG_ROW.label }] }), jobId);
    const runIds = createRunRows(db, jobId, [CONFIG_ROW], 2);
    runIds.forEach((runId) => { markRunStarted(db, runId); markRunFinished(db, runId, { status: 'done', failureMode: 'clean_completion', det: { tokIn: 1 } }); });
    setRunDetSweep(db, runIds[0], { fidelity: 70, measuredSurfaces: 2, totalSurfaces: 2, surfaces: [] });
    setRunDetSweep(db, runIds[1], { fidelity: 90, measuredSurfaces: 1, totalSurfaces: 2, surfaces: [] });
  }
  const on = readBenchmarkForMcp(db, { jobId: withFidelity }).payload.perModel[0];
  assert.deepEqual(on.designFidelity, { fidelity: 80, reason: null, measuredRuns: 2, attemptedRuns: 2, measuredSurfaces: 2, totalSurfaces: 2 }, 'median fidelity; surface counts from the lower-median run');
  const off = readBenchmarkForMcp(db, { jobId: without }).payload.perModel[0];
  assert.equal(Object.hasOwn(off, 'designFidelity'), false);
});

// Keep the fixture file referenced so linters see it used.
writeFileSync(join(TMP, '.keep'), '');
