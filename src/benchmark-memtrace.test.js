// ============================================================================
// Unit tests for #4447 — Benchmark Layer 3: Memtrace structural metrics.
// Mocked daemon ONLY — live daemon availability must not affect any test.
//   • hunk→symbol mapping incl. no-enclosing-symbol file-level fallback
//   • unique-count de-dup across hunks
//   • unsupported query → null
//   • timeout → null persisted
//   • degraded / unindexed → null
//   • dups skip-conservatism (non-JS skipped; zero analyzable additions → 0)
//   • serialization: concurrent run completions → strictly sequential analysis
//     while provider execution remains parallel (both asserted)
// Run: node --test src/benchmark-memtrace.test.js
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  parseUnifiedDiffHunks, indexNodesByFile, mapHunkToEnclosingSymbol,
  extractImpactedSymbols, extractAddedFunctionNames,
  computeRunStructuralMetrics, createBenchmarkMemtraceAnalyzer,
} from './benchmark-memtrace.js';
import { createRunRows, markRunFinished, markRunStarted, listJobRuns, setRunDetMemtrace } from './benchmark-run-store.js';

// ── in-memory DB (same pattern as benchmark-review.test.js) ─────────────────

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
        try { const r = fn(...args); raw.exec('COMMIT'); return r; }
        catch (err) { raw.exec('ROLLBACK'); throw err; }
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
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT,
      prompt_id INTEGER, error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
    );
  `);
} catch (err) {
  dbSkipReason = `no SQLite driver available in this runtime: ${err.message}`;
}

let _jobSeq = 0;
function makeFinishedRun({ det = { tokIn: 1 } } = {}) {
  _jobSeq += 1;
  db.prepare(`INSERT INTO benchmark_jobs (id, project) VALUES (?, 'unit')`).run(1000 + _jobSeq);
  const jobId = 1000 + _jobSeq;
  const [runId] = createRunRows(db, jobId, [{ label: 'm', provider: 'p', model: 'm' }], 1);
  markRunStarted(db, runId);
  markRunFinished(db, runId, { status: 'done', failureMode: 'clean_completion', det });
  return { jobId, runId };
}

const readMemtrace = (jobId, runId) =>
  listJobRuns(db, jobId).find((r) => r.id === runId)?.det?.memtrace;

// ── fixtures ─────────────────────────────────────────────────────────────────

const DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -5,2 +5,3 @@',
  '-old line',
  '+new line',
  '+function addedHelper() {',
  '@@ -20,1 +21,1 @@',
  '-x',
  '+y',
  'diff --git a/notes.txt b/notes.txt',
  '--- a/notes.txt',
  '+++ b/notes.txt',
  '@@ -1,1 +1,2 @@',
  ' keep',
  '+function fakeInText() {',
].join('\n');

const NODES = [
  { name: 'alpha', file_path: 'src/a.js', start_line: 1, end_line: 10, kind: 'function' },
  { name: 'beta', file_path: 'src/a.js', start_line: 15, end_line: 30, kind: 'function' },
  { name: 'aModule', file_path: 'src/a.js', start_line: 1, end_line: 100, kind: 'file' },
  { name: 'notesDoc', file_path: 'notes.txt', start_line: 1, end_line: 50, kind: 'file' },
  { name: 'addedHelper', file_path: 'src/legacy.js', start_line: 3, end_line: 9, kind: 'function' },
];

function mockProxy({ nodes = NODES, impact = {}, health = { ready: true, degraded: false, unavailable: false }, repoId = 'target-repo', callDelayMs = 0, onCall = null } = {}) {
  return {
    getHealth: () => health,
    resolveRepoIdForProjectPath: async () => repoId,
    async callTool(name, args = {}) {
      if (onCall) onCall(name, args);
      if (callDelayMs) await new Promise((r) => setTimeout(r, callDelayMs));
      if (name === 'get_graph_nodes') return nodes;
      if (name === 'get_impact') {
        const entry = impact[args.target];
        if (entry === undefined) return { unsupported: true };
        return { impacted: entry };
      }
      return { unsupported: true };
    },
  };
}

// ── pure-function tests ──────────────────────────────────────────────────────

test('parseUnifiedDiffHunks: old-side coordinates, added lines, new-file flag', () => {
  const hunks = parseUnifiedDiffHunks(DIFF);
  assert.equal(hunks.length, 3);
  assert.deepEqual({ file: hunks[0].file, oldStart: hunks[0].oldStart, oldLines: hunks[0].oldLines }, { file: 'src/a.js', oldStart: 5, oldLines: 2 });
  assert.deepEqual(hunks[0].addedLines, ['new line', 'function addedHelper() {']);
  assert.equal(hunks[1].oldStart, 20);
  assert.equal(hunks[2].file, 'notes.txt');

  const newFile = parseUnifiedDiffHunks([
    'diff --git a/fresh.js b/fresh.js',
    '--- /dev/null',
    '+++ b/fresh.js',
    '@@ -0,0 +1,2 @@',
    '+const x = 1;',
    '+function brandNew() {',
  ].join('\n'));
  assert.equal(newFile.length, 1);
  assert.equal(newFile[0].isNewFile, true);
});

test('mapHunkToEnclosingSymbol: smallest enclosing symbol wins', () => {
  const byFile = indexNodesByFile(NODES);
  const mapped = mapHunkToEnclosingSymbol({ file: 'src/a.js', oldStart: 5, oldLines: 2, isNewFile: false }, byFile);
  // alpha (1-10) and aModule (1-100) both enclose lines 5-6 — smallest wins.
  assert.equal(mapped.symbol?.name, 'alpha');
});

test('mapHunkToEnclosingSymbol: no enclosing symbol → file-level node fallback', () => {
  const byFile = indexNodesByFile(NODES.filter((n) => n.name !== 'aModule'));
  // Lines 12-13 fall between alpha (1-10) and beta (15-30) — no enclosing
  // symbol; without a file node the mapping is unsupported (null).
  assert.equal(mapHunkToEnclosingSymbol({ file: 'src/a.js', oldStart: 12, oldLines: 2, isNewFile: false }, byFile), null);
  // With a kind:'file' node present (even one whose recorded span does not
  // reach the hunk), it is the fallback for un-enclosed hunks.
  const withFileNode = indexNodesByFile([
    ...NODES.filter((n) => n.name !== 'aModule'),
    { name: 'aModule', file_path: 'src/a.js', start_line: 1, end_line: 1, kind: 'file' },
  ]);
  const mapped = mapHunkToEnclosingSymbol({ file: 'src/a.js', oldStart: 12, oldLines: 2, isNewFile: false }, withFileNode);
  assert.equal(mapped.fileNode?.name, 'aModule');
  // A whole-file-span node is itself the smallest enclosing symbol — also valid.
  const spanning = mapHunkToEnclosingSymbol({ file: 'src/a.js', oldStart: 12, oldLines: 2, isNewFile: false }, indexNodesByFile(NODES));
  assert.equal(spanning.symbol?.name, 'aModule');
});

test('mapHunkToEnclosingSymbol: file absent from baseline graph → newFile (zero dependents)', () => {
  const byFile = indexNodesByFile(NODES);
  assert.deepEqual(mapHunkToEnclosingSymbol({ file: 'brand/new.js', oldStart: 1, oldLines: 1, isNewFile: false }, byFile), { newFile: true });
  assert.deepEqual(mapHunkToEnclosingSymbol({ file: 'fresh.js', oldStart: 1, oldLines: 0, isNewFile: true }, byFile), { newFile: true });
});

test('extractImpactedSymbols: recognized shapes parse, unsupported shapes → null', () => {
  assert.deepEqual(extractImpactedSymbols(['a', 'b']), ['a', 'b']);
  assert.equal(extractImpactedSymbols({ impacted: [{ name: 'x', file: 'f.js' }] }).length, 1);
  assert.equal(extractImpactedSymbols({ unsupported: true }), null);
  assert.equal(extractImpactedSymbols({ ok: false }), null);
  assert.equal(extractImpactedSymbols({ something: 'else' }), null);
  assert.equal(extractImpactedSymbols(null), null);
});

test('extractAddedFunctionNames: JS-only, conservative forms, non-JS skipped', () => {
  const hunks = parseUnifiedDiffHunks(DIFF);
  // notes.txt added "function fakeInText() {" but .txt is not analyzable → skipped.
  assert.deepEqual(extractAddedFunctionNames(hunks), ['addedHelper']);
  assert.deepEqual(extractAddedFunctionNames([
    { file: 'x.ts', addedLines: ['const arrowFn = async (a) => a;', 'let notAFn = 4;'] },
  ]), ['arrowFn']);
  // No analyzable additions at all → empty list (→ dups: 0 downstream).
  assert.deepEqual(extractAddedFunctionNames([{ file: 'doc.md', addedLines: ['function ghost() {'] }]), []);
});

// ── computeRunStructuralMetrics ──────────────────────────────────────────────

test('blastRadius counts unique impacted symbols once across hunks', async () => {
  // Hunk 1 → alpha, hunk 2 → beta, notes.txt hunk → notesDoc file node.
  // Overlapping impact sets must de-dup: alpha→{s1,s2}, beta→{s2,s3}, notesDoc→{s1}.
  const proxy = mockProxy({ impact: { alpha: ['s1', 's2'], beta: ['s2', 's3'], notesDoc: ['s1'] } });
  const out = await computeRunStructuralMetrics({ proxy, repoId: 'r', diffText: DIFF });
  assert.deepEqual(out.metrics, { blastRadius: 3, dups: 1, structuralBasis: 'baseline-graph' });
});

test('dups: added function matching a baseline symbol counts; none analyzable → 0', async () => {
  const proxy = mockProxy({ impact: { alpha: [], beta: [], notesDoc: [] } });
  const withDup = await computeRunStructuralMetrics({ proxy, repoId: 'r', diffText: DIFF });
  assert.equal(withDup.metrics.dups, 1); // addedHelper already exists in src/legacy.js

  const txtOnly = [
    'diff --git a/readme.txt b/readme.txt',
    '--- a/readme.txt',
    '+++ b/readme.txt',
    '@@ -1,1 +1,2 @@',
    ' keep',
    '+function inProse() {',
  ].join('\n');
  const proxy2 = mockProxy({ nodes: [{ name: 'readmeDoc', file_path: 'readme.txt', start_line: 1, end_line: 99, kind: 'file' }], impact: { readmeDoc: [] } });
  const none = await computeRunStructuralMetrics({ proxy: proxy2, repoId: 'r', diffText: txtOnly });
  assert.equal(none.metrics.dups, 0, 'no analyzable added functions → dups 0');
});

test('unsupported impact query → null (reason), never an estimate', async () => {
  const proxy = mockProxy({ impact: {} }); // every get_impact → { unsupported: true }
  const out = await computeRunStructuralMetrics({ proxy, repoId: 'r', diffText: DIFF });
  assert.equal(out.metrics, undefined);
  assert.match(out.reason, /get_impact unsupported/);
});

test('unsupported node shape (no file/line info) → null', async () => {
  const proxy = mockProxy({ nodes: [{ name: 'lineless' }] });
  const out = await computeRunStructuralMetrics({ proxy, repoId: 'r', diffText: DIFF });
  assert.equal(out.metrics, undefined);
  assert.match(out.reason, /mapping unsupported/);
});

test('indexed file with no enclosing or file-level node → null', async () => {
  const proxy = mockProxy({ nodes: [{ name: 'beta', file_path: 'src/a.js', start_line: 15, end_line: 30, kind: 'function' }] });
  const out = await computeRunStructuralMetrics({
    proxy, repoId: 'r',
    diffText: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -5,1 +5,1 @@\n-a\n+b',
  });
  assert.equal(out.metrics, undefined);
  assert.match(out.reason, /no enclosing or file-level node/);
});

test('empty diff → blastRadius 0, dups 0 (measured no-op, not null)', async () => {
  const proxy = mockProxy({});
  const out = await computeRunStructuralMetrics({ proxy, repoId: 'r', diffText: '' });
  assert.deepEqual(out.metrics, { blastRadius: 0, dups: 0, structuralBasis: 'baseline-graph' });
});

// ── analyzer persistence paths (need the in-memory DB) ──────────────────────

const dbTest = (name, fn) => test(name, { skip: dbSkipReason || false }, fn);

dbTest('setRunDetMemtrace: merges into existing det; null det + null memtrace leaves row untouched', () => {
  const { jobId, runId } = makeFinishedRun({ det: { tokIn: 7 } });
  setRunDetMemtrace(db, runId, { blastRadius: 2, dups: 0, structuralBasis: 'baseline-graph' });
  const run = listJobRuns(db, jobId).find((r) => r.id === runId);
  assert.equal(run.det.tokIn, 7, 'existing det fields preserved');
  assert.deepEqual(run.det.memtrace, { blastRadius: 2, dups: 0, structuralBasis: 'baseline-graph' });

  const bare = makeFinishedRun({ det: null });
  assert.deepEqual(setRunDetMemtrace(db, bare.runId, null), { updated: false });
  assert.equal(listJobRuns(db, bare.jobId).find((r) => r.id === bare.runId).det, null);
});

dbTest('successful analysis persists exact det.memtrace block', async () => {
  const { jobId, runId } = makeFinishedRun();
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ impact: { alpha: ['s1'], beta: [], notesDoc: [] } }),
    getDiff: () => DIFF,
  });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.deepEqual(readMemtrace(jobId, runId), { blastRadius: 1, dups: 1, structuralBasis: 'baseline-graph' });
});

dbTest('degraded daemon (#4432 breaker) → det.memtrace null persisted, daemon never queried', async () => {
  const { jobId, runId } = makeFinishedRun();
  const calls = [];
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ health: { ready: true, degraded: true }, onCall: (n) => calls.push(n) }),
    getDiff: () => DIFF,
  });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.equal(readMemtrace(jobId, runId), null);
  assert.deepEqual(calls, [], 'degraded → skip, no daemon queries');
});

dbTest('unindexed target project (no repo id) → det.memtrace null persisted', async () => {
  const { jobId, runId } = makeFinishedRun();
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ repoId: null }),
    getDiff: () => DIFF,
  });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.equal(readMemtrace(jobId, runId), null);
});

dbTest('unavailable daemon → det.memtrace null persisted', async () => {
  const { jobId, runId } = makeFinishedRun();
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ health: { ready: false, degraded: false, unavailable: true } }),
    getDiff: () => DIFF,
  });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.equal(readMemtrace(jobId, runId), null);
});

dbTest('timeout → det.memtrace null persisted, analysis always resolves', async () => {
  const { jobId, runId } = makeFinishedRun();
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ callDelayMs: 200 }),
    getDiff: () => DIFF,
    timeoutMs: 25, // analysis cannot finish inside the window
  });
  const t0 = Date.now();
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.ok(Date.now() - t0 < 5_000, 'resolved promptly, not hung');
  assert.equal(readMemtrace(jobId, runId), null);
});

dbTest('unsupported query via analyzer → null persisted (not an estimate)', async () => {
  const { jobId, runId } = makeFinishedRun();
  const analyzer = createBenchmarkMemtraceAnalyzer({
    proxy: mockProxy({ impact: {} }),
    getDiff: () => DIFF,
  });
  await analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/target', worktreePath: '/wt' });
  assert.equal(readMemtrace(jobId, runId), null);
});

// ── serialization ────────────────────────────────────────────────────────────

dbTest('concurrent run completions → strictly sequential analysis; provider path never blocked', async () => {
  const r1 = makeFinishedRun();
  // Same job for all three runs (per-job serialization is the contract).
  const jobId = r1.jobId;
  const [runB] = createRunRows(db, jobId, [{ label: 'b', provider: 'p', model: 'b' }], 1);
  const [runC] = createRunRows(db, jobId, [{ label: 'c', provider: 'p', model: 'c' }], 1);
  markRunStarted(db, runB);
  markRunFinished(db, runB, { status: 'done', failureMode: 'clean_completion', det: { tokIn: 1 } });
  markRunStarted(db, runC);
  markRunFinished(db, runC, { status: 'done', failureMode: 'clean_completion', det: { tokIn: 1 } });

  let active = 0;
  let maxActive = 0;
  const analysisOrder = [];
  const proxy = {
    getHealth: () => ({ ready: true, degraded: false }),
    resolveRepoIdForProjectPath: async () => 'r',
    async callTool(name) {
      if (name === 'get_graph_nodes') {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 30));
        active -= 1;
        return NODES;
      }
      return { impacted: [] };
    },
  };
  const analyzer = createBenchmarkMemtraceAnalyzer({ proxy, getDiff: () => DIFF.split('diff --git a/notes')[0] });

  // Simulate three PARALLEL provider runs completing near-simultaneously; each
  // enqueues its analysis on completion, exactly like track.onFinish does.
  const providerFinishedAt = [];
  const analysisPromises = [];
  await Promise.all([r1.runId, runB, runC].map((runId, i) => (async () => {
    await new Promise((r) => setTimeout(r, i)); // near-simultaneous completions
    const p = analyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot: '/t', worktreePath: '/wt' });
    analysisPromises.push(p.then(() => analysisOrder.push(runId)));
    providerFinishedAt.push(Date.now());
  })()));

  // Provider side: all three completions returned BEFORE any analysis finished
  // (enqueue is detached — provider execution stays parallel and unblocked).
  assert.equal(analysisOrder.length, 0, 'no analysis completed while providers were finishing');
  assert.equal(providerFinishedAt.length, 3);

  await Promise.all(analysisPromises);
  // Analysis side: strictly one-at-a-time, in enqueue order.
  assert.equal(maxActive, 1, 'analyses never overlapped');
  assert.deepEqual(analysisOrder, [r1.runId, runB, runC], 'sequential in enqueue order');
  for (const runId of [r1.runId, runB, runC]) {
    assert.deepEqual(readMemtrace(jobId, runId)?.structuralBasis, 'baseline-graph');
  }
});
