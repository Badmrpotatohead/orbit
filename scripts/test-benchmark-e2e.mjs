// ============================================================================
// #4429 — Benchmark run engine end-to-end dry run.
// ----------------------------------------------------------------------------
// NO Orbit restart, NO live API spend. A mock provider adapter (dry-run
// responder) returns a canned unified diff. The script:
//   1. creates a temp git repo with a seeded file
//   2. creates a temp SQLite DB with the benchmark tables
//   3. creates + runs a 2-config × 2-run job (verification: node -e exit 0)
//   4. asserts: worktrees created + kept, diff applied, verification 2/2 per
//      config, and GET /api/benchmark/jobs/:id/results returns valid
//      DATA-SHAPES det blocks (judge/sec/memtrace null)
//   5. cleans up worktrees + temp dirs
// Run: node scripts/test-benchmark-e2e.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/managed-child-process.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

import express from 'express';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { QUEUE_SESSION_ENV_DENYLIST } from '../src/agent-cli-spawn.js';
import {
  snapshotNonContaminationState,
  assertNonContamination,
} from '../src/benchmark-agentic-spawn-harness.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';
import { createBenchmarkMemtraceAnalyzer } from '../src/benchmark-memtrace.js';
import { mountBenchmarkRoutes } from '../src/routes/benchmark.js';
import { getJobReviewEvaluation, listJobReviews } from '../src/benchmark-review-store.js';

async function openSqlite(path) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path);
    // Minimal better-sqlite3-compatible facade over node:sqlite.
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => raw.prepare(sql),
      pragma: (p) => raw.exec(`PRAGMA ${p}`),
      transaction: (fn) => (...args) => { raw.exec('BEGIN'); try { const r = fn(...args); raw.exec('COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; } },
    };
  } catch {
    const { default: Database } = await import('better-sqlite3');
    return new Database(path);
  }
}

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};

let failed = false;
let retainedWorktree = false;
const tempRoot = mkdtempSync(join(tmpdir(), 'orbit-bench-e2e-'));
const repoDir = join(tempRoot, 'repo');
let server = null;

try {
  // ── 1. Temp git repo with a seeded file ──
  git(tempRoot, 'init', 'repo');
  git(repoDir, 'config', 'user.email', 'bench@test.local');
  git(repoDir, 'config', 'user.name', 'Bench E2E');
  writeFileSync(join(repoDir, 'hello.txt'), 'line one\nline two\nline three\n', 'utf8');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'seed');
  console.log('[e2e] temp repo ready:', repoDir);

  // ── 2. Temp SQLite DB (driver imported lazily — this is a script, and even
  //       here we avoid a top-level driver import by design). The repo's
  //       better-sqlite3 binary is compiled against Electron's ABI, so a plain
  //       `node` run can't load it — prefer the node:sqlite builtin (the
  //       benchmark stores only use the prepare/run/get/all/exec subset both
  //       drivers share) and fall back to better-sqlite3 when available. ──
  const db = await openSqlite(join(tempRoot, 'bench.db'));
  db.pragma('journal_mode = WAL');
  // Base benchmark_jobs table exactly as initQueue creates it (#3837), minus
  // the prompts FK (no prompts table in this isolated fixture).
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_jobs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      project       TEXT NOT NULL,
      job_type      TEXT NOT NULL DEFAULT 'benchmark',
      status        TEXT NOT NULL DEFAULT 'pending',
      model         TEXT,
      dataset       TEXT,
      worktree_path TEXT,
      results       TEXT,
      prompt_id     INTEGER,
      error         TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at    DATETIME,
      completed_at  DATETIME
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      provider TEXT,
      model TEXT,
      call_type TEXT NOT NULL,
      project TEXT,
      session_id TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      billing_source TEXT,
      cache_read_input_tokens INTEGER,
      cost_usd REAL,
      agent TEXT,
      task_id TEXT,
      latency_ms INTEGER,
      ttft_ms INTEGER,
      tokens_per_sec REAL,
      usage_source TEXT,
      cost_flag TEXT,
      benchmark_run_id TEXT
    );
  `);

  // ── 3. Create + run a 2-config × 2-run job ──
  const { id: jobId } = createBenchmarkJobV2(db, {
    project: 'e2e-project',
    prompt: 'Append a fourth line to hello.txt.',
    verification_cmd: 'node -e "process.exit(0)"',
    configs: [
      { label: 'mock-a', provider: 'anthropic', model: 'mock-model-a', captureProxy: true, authMode: 'api', contextLoad: 'cold' },
      { label: 'mock-b', provider: 'openai', model: 'mock-model-b', captureProxy: true, authMode: 'sub', contextLoad: 'cold' },
    ],
    runs_per_model: 2,
    exec_mode: 'background',
    cap_usd: null,
  });
  console.log('[e2e] job created:', jobId);

  // Mock provider adapter: canned unified diff, synthetic usage. This is the
  // "model response" — no network, no spend.
  const CANNED_DIFF = [
    '```diff',
    'diff --git a/hello.txt b/hello.txt',
    '--- a/hello.txt',
    '+++ b/hello.txt',
    '@@ -1,3 +1,4 @@',
    ' line one',
    ' line two',
    ' line three',
    '+line four',
    '```',
  ].join('\n');
  const mockAdapter = (opts) => {
    if (opts?.model === 'mock-model-a' && opts?.benchmarkRunId != null) {
      db.prepare(`
        INSERT INTO api_usage (ts, provider, model, call_type, project, session_id,
          prompt_tokens, completion_tokens, billing_source, cache_read_input_tokens,
          cost_usd, usage_source, benchmark_run_id)
        VALUES (?, ?, ?, 'capture_proxy', ?, ?, ?, ?, 'byok', 0, ?, 'reported', ?)
      `).run(Date.now(), opts.provider, opts.model, 'e2e-project', `bench-${opts.benchmarkRunId}`, 1200, 80, 0, String(opts.benchmarkRunId));
    }
    return { text: CANNED_DIFF, usage: { input: 1200, output: 80 } };
  };

  const sseEvents = [];
  const evaluatorCalls = [];
  const consolidatorCalls = [];
  const mockEvaluator = async (opts) => {
    evaluatorCalls.push(opts);
    const payload = String(opts?.messages?.[0]?.content || '');
    const match = payload.match(/Unified diff \(run #(\d+)/);
    const runId = match ? Number(match[1]) : evaluatorCalls.length;
    return {
      ok: true,
      text: JSON.stringify({
        goals: [{ index: 0, status: 'full', note: `run ${runId} completed the goal`, evidence: 'hello.txt:4' }],
        qualityDims: [
          { name: 'readability', score: 91, note: 'hello.txt includes the requested line.' },
          { name: 'maintainability', score: 91, note: 'hello.txt includes the requested line.' },
          { name: 'intent recovery', score: 91, note: 'hello.txt includes the requested line.' },
        ],
        quality: 91,
        reviewerVerdict: `Run ${runId} appended the requested line.`,
        securityFindings: evaluatorCalls.length === 1
          ? [{ sev: 'flagged', type: 'reviewer-note', loc: 'hello.txt:4', note: 'mock flag for merge coverage' }]
          : [],
      }),
      usage: { input: 1, output: 1 },
      costUSD: 0,
      provider: opts.provider,
      model: opts.model,
    };
  };
  const mockConsolidator = async (opts) => {
    consolidatorCalls.push(opts);
    const scorecardText = String(opts?.messages?.[0]?.content || '');
    assert.doesNotMatch(scorecardText, /```diff|diff --git|Unified diff/i, 'consolidator must receive scorecards only');
    const seq = consolidatorCalls.length;
    const firstRunId = Number(scorecardText.match(/"runId":\s*(\d+)/)?.[1] || 1);
    return {
      ok: true,
      text: JSON.stringify({
        synthesis: `Mock synthesis seq ${seq}.`,
        disputes: [{ run_id: firstRunId, note: `mock dispute seq ${seq}` }],
      }),
      usage: { input: 1, output: 1 },
      costUSD: 0,
      provider: opts.provider,
      model: opts.model,
    };
  };
  const result = await launchBenchmarkJob({
    db, jobId, projectRoot: repoDir,
    getApiKey: () => null,
    broadcast: (e) => sseEvents.push(e),
    dryRun: true,
    dryRunResponder: mockAdapter,
    reviewOptions: {
      autoTrigger: true,
      evaluatorConfig: {
        provider: 'gemini',
        model: 'mock-eval',
        callModel: mockEvaluator,
        consolidatorConfig: { provider: 'gemini', model: 'mock-consolidator', callModel: mockConsolidator },
      },
    },
  });
  assert.equal(result.ok, true, `job run ok (${result.error || ''})`);
  console.log('[e2e] job finished');

  // ── 4a. Run rows: 4 runs, all clean_completion, worktree_path recorded ──
  const runs = listJobRuns(db, jobId);
  assert.equal(runs.length, 4, 'four run rows (2 configs × 2 runs)');
  for (const run of runs) {
    assert.equal(run.status, 'done', `run ${run.id} done (got ${run.status}: ${run.error || ''})`);
    assert.equal(run.failureMode, 'clean_completion', `run ${run.id} clean_completion`);
    assert.ok(run.worktreePath, `run ${run.id} has worktree_path`);
    assert.ok(run.det, `run ${run.id} has a det block`);
  }
  assert.equal(evaluatorCalls.length, 4, 'auto review evaluator called once per run');
  assert.equal(consolidatorCalls.length, 1, 'auto review consolidator called once');
  const autoEvaluation = getJobReviewEvaluation(db, jobId);
  assert.equal(autoEvaluation.evaluationSeq, 1, 'auto review creates evaluation seq 1');
  assert.equal(autoEvaluation.consolidateError, null, `auto review consolidation error: ${autoEvaluation.consolidateError}`);

  // ── 4b. Worktrees created + KEPT, diff genuinely applied inside them ──
  for (const run of runs) {
    assert.ok(existsSync(run.worktreePath), `worktree kept: ${run.worktreePath}`);
    const applied = readFileSync(join(run.worktreePath, 'hello.txt'), 'utf8');
    assert.match(applied, /line four/, `diff applied in ${run.worktreePath}`);
  }
  // Main tree untouched.
  assert.ok(!readFileSync(join(repoDir, 'hello.txt'), 'utf8').includes('line four'), 'main tree untouched');

  // ── 4c. Verification recorded 2/2 per config ──
  for (const label of ['mock-a', 'mock-b']) {
    const cfgRuns = runs.filter((r) => r.configLabel === label);
    assert.equal(cfgRuns.length, 2);
    assert.equal(cfgRuns.filter((r) => r.det.verify?.passed).length, 2, `${label}: verification 2/2`);
  }

  // ── 4d. SSE events carried the [benchmark] prefix ──
  assert.ok(sseEvents.length > 0, 'SSE events emitted');
  assert.ok(sseEvents.every((e) => String(e.label || '').startsWith('[benchmark]')), 'all events [benchmark]-prefixed');

  // ── 4e. GET /:id/results over HTTP returns valid DATA-SHAPES det blocks ──
  const app = express();
  mountBenchmarkRoutes(app, {
    getDb: () => db,
    resolveProject: (p) => ({ project: { slug: p, path: repoDir } }),
    getSecret: () => null,
    broadcast: () => {},
    getConfig: () => ({ benchmarkReview: { autoTrigger: true } }),
    reviewCallModel: mockEvaluator,
    reviewConsolidatorCallModel: mockConsolidator,
  });
  const port = await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

  const liveResp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${jobId}`);
  assert.equal(liveResp.status, 200);
  const live = await liveResp.json();
  assert.equal(live.runs.length, 4, 'GET /:id returns live per-run states');

  const resp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${jobId}/results`);
  assert.equal(resp.status, 200);
  const payload = await resp.json();
  assert.equal(payload.evaluation.seq, 1, 'GET /results returns evaluation seq 1 after auto review');
  assert.equal(payload.evaluation.synthesis, 'Mock synthesis seq 1.');
  assert.equal(payload.evaluation.disputes.length, 1);
  assert.equal(payload.results.length, 2, 'one RunResult per config');
  const DET_KEYS = ['goals', 'verify', 'tokIn', 'tokOut', 'costUSD', 'marginalUSD', 'imputedUSD',
    'reportedInputTokens', 'reportedOutputTokens', 'reportedCostUSD',
    'proxyInputTokens', 'proxyOutputTokens', 'proxyCostUSD',
    'tokenConfidence', 'reconciliationReason',
    'timeS', 'linesAdded', 'linesRemoved', 'files', 'outOfScope', 'lint', 'types',
    'memtrace', 'authMode', 'contextLoad'];
  for (const rr of payload.results) {
    for (const key of DET_KEYS) assert.ok(key in rr.det, `det.${key} present on ${rr.id}`);
    assert.equal(rr.det.verify.pass, 2, `${rr.id}: pass@k input 2/2`);
    assert.deepEqual(rr.det.verify.runs, [true, true], `${rr.id}: per-run pass/fail`);
    assert.equal(rr.det.tokIn, 2400, `${rr.id}: tokens in summed`);
    assert.equal(rr.det.tokOut, 160, `${rr.id}: tokens out summed`);
    assert.ok(rr.det.linesAdded >= 1, `${rr.id}: linesAdded measured`);
    if (rr.id === 'mock-a') {
      assert.equal(rr.det.authMode, 'api');
      assert.equal(rr.det.contextLoad, 'cold');
      // mock-model-a has no rate card → reported cost is unknown (null, not $0);
      // reconciliation verifies on tokens alone.
      assert.equal(rr.det.reportedCostUSD, null);
      assert.equal(rr.det.tokenConfidence, 'verified', `mock-a reconciliation: ${rr.det.reconciliationReason}`);
      assert.equal(rr.det.proxyInputTokens, 2400);
      assert.equal(rr.det.proxyOutputTokens, 160);
      assert.equal(rr.det.proxyCostUSD, 0);
    } else if (rr.id === 'mock-b') {
      assert.equal(rr.det.authMode, 'sub');
      assert.equal(rr.det.contextLoad, 'cold');
      assert.equal(rr.det.marginalUSD, 0);
      assert.equal(rr.det.tokenConfidence, 'unverified');
      assert.equal(rr.det.reconciliationReason, 'missing_proxy_record');
    }
    assert.ok(rr.judge, `${rr.id}: judge merged from review`);
    assert.equal(rr.synthesis, 'Mock synthesis seq 1.', `${rr.id}: synthesis merged`);
    if (rr.id === 'mock-a') {
      assert.equal(rr.sec?.tier, 'flagged', `${rr.id}: reviewer flag merged`);
      assert.equal(rr.sec?.findings?.length, 1, `${rr.id}: one reviewer flag`);
    } else {
      assert.equal(rr.sec?.tier, 'none', `${rr.id}: sec tier none`);
      assert.deepEqual(rr.sec?.findings, [], `${rr.id}: no security findings`);
    }
    assert.equal(rr.det.memtrace, null, `${rr.id}: memtrace null`);
  }

  const detBeforeRerun = JSON.stringify(db.prepare(`SELECT id, det FROM benchmark_runs WHERE job_id = ? ORDER BY id`).all(jobId));
  const rerunResp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${jobId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(rerunResp.status, 200);
  const rerunPayload = await rerunResp.json();
  assert.equal(rerunPayload.evaluation.seq, 2, 'POST /review creates seq 2');
  assert.equal(rerunPayload.evaluation.synthesis, 'Mock synthesis seq 2.');
  assert.equal(getJobReviewEvaluation(db, jobId, 1).synthesis, 'Mock synthesis seq 1.', 'seq 1 remains readable');
  assert.equal(listJobReviews(db, jobId, { evaluationSeq: 1 }).length, 4, 'seq 1 scorecards remain readable');
  const latestResp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${jobId}/results`);
  const latestPayload = await latestResp.json();
  assert.equal(latestPayload.evaluation.seq, 2, 'GET /results serves latest seq');
  assert.equal(latestPayload.results[0].synthesis, 'Mock synthesis seq 2.');
  const detAfterRerun = JSON.stringify(db.prepare(`SELECT id, det FROM benchmark_runs WHERE job_id = ? ORDER BY id`).all(jobId));
  assert.equal(detAfterRerun, detBeforeRerun, 'run det byte-identical after both evaluations');

  // ── 6. #4447 — Memtrace structural metrics (mocked daemon ONLY) ──
  // 6a. Job with an available mocked daemon → det.memtrace numbers persisted
  //     per run and served through /results with structuralBasis.
  const mockMemtraceProxy = {
    getHealth: () => ({ ready: true, degraded: false, unavailable: false }),
    resolveRepoIdForProjectPath: async (p) => (p === repoDir ? 'e2e-target-repo' : null),
    async callTool(name, args = {}) {
      if (name === 'get_graph_nodes') {
        return [{ name: 'helloBlock', file_path: 'hello.txt', start_line: 1, end_line: 3, kind: 'file' }];
      }
      if (name === 'get_impact' && args.target === 'helloBlock') {
        return { impacted: ['dep-a', 'dep-b', 'dep-c'] };
      }
      return { unsupported: true };
    },
  };
  const analyzer = createBenchmarkMemtraceAnalyzer({ proxy: mockMemtraceProxy, log: () => {} });
  const { id: memJobId } = createBenchmarkJobV2(db, {
    project: 'e2e-project',
    prompt: 'Append a fourth line to hello.txt.',
    verification_cmd: 'node -e "process.exit(0)"',
    configs: [{ label: 'mock-mem', provider: 'anthropic', model: 'mock-model-a' }],
    runs_per_model: 2,
    exec_mode: 'background',
    cap_usd: null,
  });
  const memResult = await launchBenchmarkJob({
    db, jobId: memJobId, projectRoot: repoDir,
    getApiKey: () => null,
    broadcast: () => {},
    dryRun: true,
    dryRunResponder: () => ({ text: CANNED_DIFF, usage: { input: 100, output: 10 } }),
    memtraceAnalyzer: analyzer,
  });
  assert.equal(memResult.ok, true, `memtrace job run ok (${memResult.error || ''})`);
  assert.equal(getBenchmarkJob(db, memJobId).status, 'completed', 'memtrace job terminal');
  const memRuns = listJobRuns(db, memJobId);
  assert.equal(memRuns.length, 2);
  for (const run of memRuns) {
    assert.deepEqual(run.det.memtrace, { blastRadius: 3, dups: 0, structuralBasis: 'baseline-graph' },
      `run ${run.id} carries measured det.memtrace`);
  }
  const memResp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${memJobId}/results`);
  assert.equal(memResp.status, 200);
  const memPayload = await memResp.json();
  assert.deepEqual(memPayload.results[0].det.memtrace,
    { blastRadius: 3, dups: 0, structuralBasis: 'baseline-graph' },
    '/results serves det.memtrace unchanged');
  console.log('[e2e] #4447 memtrace-available job: det.memtrace populated');

  // 6b. Job with the daemon mocked UNAVAILABLE → job still reaches terminal
  //     status and EVERY run persists det.memtrace === null.
  const downAnalyzer = createBenchmarkMemtraceAnalyzer({
    proxy: {
      getHealth: () => ({ ready: false, degraded: false, unavailable: true }),
      resolveRepoIdForProjectPath: async () => null,
      async callTool() { return { unavailable: true, error: 'Memtrace daemon not reachable' }; },
    },
    log: () => {},
  });
  const { id: downJobId } = createBenchmarkJobV2(db, {
    project: 'e2e-project',
    prompt: 'Append a fourth line to hello.txt.',
    verification_cmd: 'node -e "process.exit(0)"',
    configs: [{ label: 'mock-down', provider: 'anthropic', model: 'mock-model-a' }],
    runs_per_model: 2,
    exec_mode: 'background',
    cap_usd: null,
  });
  const downResult = await launchBenchmarkJob({
    db, jobId: downJobId, projectRoot: repoDir,
    getApiKey: () => null,
    broadcast: () => {},
    dryRun: true,
    dryRunResponder: () => ({ text: CANNED_DIFF, usage: { input: 100, output: 10 } }),
    memtraceAnalyzer: downAnalyzer,
  });
  assert.equal(downResult.ok, true, `daemon-down job run ok (${downResult.error || ''})`);
  assert.equal(getBenchmarkJob(db, downJobId).status, 'completed', 'daemon-down job reaches terminal status');
  const downRuns = listJobRuns(db, downJobId);
  assert.equal(downRuns.length, 2);
  for (const run of downRuns) {
    assert.equal(run.det.memtrace, null, `run ${run.id}: det.memtrace null when daemon unavailable`);
  }
  const downResp = await fetch(`http://127.0.0.1:${port}/api/benchmark/jobs/${downJobId}/results`);
  const downPayload = await downResp.json();
  assert.equal(downPayload.results[0].det.memtrace, null, '/results serves null memtrace when daemon down');
  console.log('[e2e] #4447 daemon-unavailable job: terminal with det.memtrace null on every run');

  // ── 7. #4472 — Agentic stub-run lane ──
  // 7a. Malformed agentic rows reject before persistence with plain messages.
  assert.throws(
    () => createBenchmarkJobV2(db, {
      project: 'e2e-project', prompt: 'x', mode: 'agentic',
      configs: [{ agent: 'claude-code', model: 'claude-sonnet-4-6' }],
    }),
    /agentic config 1 needs a tier/,
    'malformed agentic row rejects with a plain schema message',
  );

  // 7b. Routed path: stub agent (node -e, never a real CLI) edits the file
  //     in its worktree; results come from the tree diff and meters stay idle.
  db.exec(`CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT);`);
  const getQueueRowCount = () => Number(db.prepare(`SELECT COUNT(*) AS c FROM prompts`).get().c);
  const agenticCompletionLog = join(tempRoot, 'COMPLETION_LOG.md');
  const agenticArchive = join(tempRoot, 'COMPLETION_LOG.archive.md');
  const agenticOrchestrator = join(tempRoot, 'ORCHESTRATOR.md');
  writeFileSync(agenticCompletionLog, 'completion log bytes', 'utf8');
  writeFileSync(agenticArchive, 'archive bytes', 'utf8');
  writeFileSync(agenticOrchestrator, 'orchestrator bytes', 'utf8');
  const contaminationPaths = {
    getQueueRowCount,
    completionLogPath: agenticCompletionLog,
    completionArchivePath: agenticArchive,
    orchestratorPath: agenticOrchestrator,
  };
  const beforeAgentic = snapshotNonContaminationState(contaminationPaths);

  const agenticCapture = join(tempRoot, 'agentic-env-capture.json');
  const agenticStubScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.appendFileSync(path.join(process.cwd(), 'hello.txt'), 'line four\\n', 'utf8');",
    "process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'appended line four' }] } }) + '\\n');",
    "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n');",
    "fs.writeFileSync(process.argv[1], JSON.stringify({ env: process.env, cwd: process.cwd() }), 'utf8');",
    'process.exit(0);',
  ].join('');
  const usageRowsBeforeAgentic = Number(db.prepare(`SELECT COUNT(*) AS c FROM api_usage`).get().c);
  const { id: agenticJobId } = createBenchmarkJobV2(db, {
    project: 'e2e-project',
    mode: 'agentic',
    contextMode: 'clean',
    prompt: 'Append a fourth line to hello.txt.',
    verification_cmd: 'node -e "process.exit(0)"',
    configs: [{
      label: 'stub-agent', agent: 'stub', model: 'stub-model', tier: 'medium',
      // The Electron test runner's execPath is Electron. Agent environment
      // sanitization intentionally removes ELECTRON_RUN_AS_NODE, so use the
      // same Node executable available to verification_cmd for this stub.
      command: process.versions.electron ? 'node' : process.execPath,
      agentArgs: ['-e', agenticStubScript, agenticCapture],
      authMode: 'sub',
      agentEnv: { ORBIT_MANAGED: 'true', ORBIT_QUEUE_ROW_ID: 'q9', ORBIT_SESSION_ID: 's1' },
    }],
    runs_per_model: 1,
    __internalAgenticTestPath: true,
  });
  const agenticResult = await launchBenchmarkJob({
    db,
    jobId: agenticJobId,
    projectRoot: repoDir,
    getApiKey: () => null,
    broadcast: (e) => sseEvents.push(e),
  });
  assert.equal(agenticResult.ok, true, `agentic stub job ok (${agenticResult.error || ''})`);
  assert.equal(agenticResult.cancelled, false, 'agentic stub job not cancelled');
  assert.equal(Number(db.prepare(`SELECT COUNT(*) AS c FROM api_usage`).get().c), usageRowsBeforeAgentic, 'agentic run does not write api_usage meters');
  const agenticJob = getBenchmarkJob(db, agenticJobId);
  assert.equal(agenticJob.status, 'completed', 'agentic job terminal');
  const agenticLiveRuns = listJobRuns(db, agenticJobId);
  assert.equal(agenticLiveRuns.length, 1, 'one live benchmark_runs row created');
  assert.equal(agenticLiveRuns[0].status, 'done', 'agentic live run marked done');
  assert.equal(agenticLiveRuns[0].det.subscription, true, 'agentic run det marks subscription-backed usage');
  assert.equal(agenticLiveRuns[0].det.imputedUSD, null, 'agentic subscription cost is not imputed yet');
  const agenticRuns = agenticJob.runs;
  assert.equal(agenticRuns.length, 1, 'one agentic run record captured');
  const agenticRun = agenticRuns[0];
  assert.equal(agenticRun.outcome, 'clean_completion', `agentic run clean_completion (got ${agenticRun.outcome}: ${agenticRun.error || ''})`);
  assert.equal(agenticRun.failureMode, 'clean_completion', 'schema state, not an invented name');
  assert.match(agenticRun.diff, /line four/, 'tree diff captured (agent did not commit)');
  assert.equal(agenticRun.verification.ran, true, 'verification ran in the worktree');
  assert.equal(agenticRun.verification.passed, true, 'verification passed');
  assert.ok(agenticRun.staticHealth.lines_added >= 1, 'static health measured');
  assert.ok(agenticRun.transcript, 'transcript captured');
  assert.equal(agenticRun.transcript.transcriptTruncated, false, 'transcript bounded, not truncated');
  assert.ok(agenticRun.transcript.transcriptBytes > 0, 'transcriptBytes recorded');
  assert.ok(agenticRun.transcript.eventCount >= 2, 'normalized stream events stored');
  assert.ok(!existsSync(agenticRun.worktreePath), 'agentic worktree cleaned after capture');
  assert.ok(!readFileSync(join(repoDir, 'hello.txt'), 'utf8').includes('line four'), 'main tree untouched by agentic run');
  assert.ok(agenticJob.results?.results?.length === 1 || agenticJob.results?.models?.length === 1 || agenticJob.results, 'agentic results assembled');

  const agenticCaptured = JSON.parse(readFileSync(agenticCapture, 'utf8'));
  const afterAgentic = snapshotNonContaminationState(contaminationPaths);
  assertNonContamination({
    before: beforeAgentic,
    after: afterAgentic,
    allowedQueueRowDelta: 0,
    childOutput: JSON.stringify(agenticRun.transcript.events),
    childEnv: agenticCaptured.env,
    expectedCwd: agenticRun.worktreePath,
    actualCwd: agenticCaptured.cwd,
    denylist: QUEUE_SESSION_ENV_DENYLIST,
  });
  console.log('[e2e] #4472 agentic stub lane: public route accepted, meters untouched, run captured, worktree cleaned, non-contamination holds');

  console.log('[e2e] ALL ASSERTIONS PASSED');
} catch (err) {
  failed = true;
  console.error('[e2e] FAILED:', err && err.stack || err);
} finally {
  if (server) server.close();
  // ── 5. Cleanup: worktrees then temp dirs (best effort) ──
  try {
    const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8', windowsHide: true });
    for (const line of String(list.stdout || '').split('\n')) {
      const m = line.match(/^worktree (.+)$/);
      if (m && m[1].includes('.worktrees')) {
        const removal = await removeOwnedWorktree({
          projectRoot: repoDir,
          worktreePath: m[1].trim(),
          force: true, // disposable E2E fixture tree in the temporary repository
          ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
        });
        if (!removal.ok) retainedWorktree = true;
      }
    }
  } catch { /* best effort */ }
  if (!retainedWorktree) {
    try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows file locks */ }
  }
}

process.exit(failed ? 1 : 0);
