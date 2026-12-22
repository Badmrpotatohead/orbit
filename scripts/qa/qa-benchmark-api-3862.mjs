// qa-benchmark-api-3862.mjs — Orbit Benchmark Mode Phase 1 (API mode) end-to-end QA (#3862)
// ============================================================================
// Proves the full API-mode benchmark chain works end to end against REAL code:
//   egress (dry-run) -> apply (in a per-run worktree) -> verification command
//   -> pass@k in the authoritative {k,value} shape -> static health metrics
//   -> assembled job results readable the way the MCP tool / REST endpoint read.
//
// Self-contained: spins up a throwaway git repo + an isolated ORBIT_CONFIG_DIR so
// the real queue.js worktree helpers + benchmark-store + benchmark-executor run
// against a real SQLite DB. No external API spend (dry-run egress). Asserts every
// per-run worktree is cleaned up afterwards (no orphans).
// ============================================================================

import { execFileSync } from '../../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const checks = [];
const failed = [];
const t0 = Date.now();

function check(name, pass, message) {
  checks.push({ name, pass: !!pass, message: pass ? 'OK' : (message || 'failed') });
  if (!pass) failed.push({ name, message: message || 'failed' });
  return !!pass;
}
function done(pass, environment_error = null, extra = {}) {
  console.log(JSON.stringify({
    script: 'qa-benchmark-api-3862',
    pass: !!pass && failed.length === 0,
    checks, failed, skipped: false, environment_error,
    duration_ms: Date.now() - t0,
    ...extra,
  }));
  process.exit(pass && failed.length === 0 ? 0 : 1);
}
function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim(); }

// ── Isolated config dir + temp repo ────────────────────────────────────────
const tmpRoot = mkdtempSync(join(tmpdir(), 'orbit-bench-qa-'));
const orbitDir = join(tmpRoot, '.orbit');
const repo = join(tmpRoot, 'repo');
mkdirSync(join(orbitDir, 'logs'), { recursive: true });
mkdirSync(repo, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir; // MUST be set before importing queue.js/paths.js

try {
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 'qa@orbit.test'], repo);
  git(['config', 'user.name', 'Orbit QA'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  writeFileSync(join(repo, 'README.md'), '# base\n', 'utf8');
  writeFileSync(join(repo, '.gitignore'), '.worktrees/\n', 'utf8');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
} catch (e) {
  done(false, `git setup failed: ${e.message}`);
}
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({ projects: { benchqa: { path: repo } } }, null, 2), 'utf8');

let queue, store, exec, schema, routes;
try {
  queue = await import('../../src/queue.js');
  store = await import('../../src/benchmark-store.js');
  exec = await import('../../src/benchmark-executor.js');
  schema = await import('../../src/benchmark-schema.js');
  routes = await import('../../src/routes/benchmark.js');
  await queue.initQueue();
} catch (e) {
  done(false, `module import / initQueue failed: ${e.message}`);
}

const cleanupAll = () => { try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort */ } };

try {
  const db = queue.getDb();

  // ── 0. Unit-check the pass@k math (unbiased + beta-binomial) ──
  check('passAtK n=3,c=1,k=1 == 1/3', Math.abs(schema.computePassAtK(3, 1, 1) - 1 / 3) < 1e-9);
  check('passAtK n=3,c=3,k=1 == 1', schema.computePassAtK(3, 3, 1) === 1);
  check('passAtK n=3,c=0,k=1 == 0', schema.computePassAtK(3, 0, 1) === 0);
  check('passAtK n=5,c=2,k=2 in (0,1)', (() => { const v = schema.computePassAtK(5, 2, 2); return v > 0 && v < 1; })());
  const bb = schema.passAtKBetaBinomial(3, 2, 1);
  check('betaBinomial returns {k,value} shape', bb.k === 1 && typeof bb.value === 'number');
  check('betaBinomial CI brackets value', bb.ciLow <= bb.value + 1e-9 && bb.ciHigh >= bb.value - 1e-9);
  check('validatePassAtK accepts entry', schema.validatePassAtK(bb).valid === true);

  // ── 1. Create a benchmark job (1 task, 2 models, N=3) ──
  const isWin = process.platform === 'win32';
  const verification = isWin
    ? `if ((Get-Content bench_artifact_task-1.txt -Raw) -match 'OK') { exit 0 } else { exit 1 }`
    : `grep -q OK bench_artifact_task-1.txt`;

  const config = {
    mode: 'api',
    name: 'qa-acceptance',
    configs: [
      { label: 'Sonnet 4.6 (dry)', provider: 'anthropic', model: 'claude-sonnet-4-6' },
      { label: 'DeepSeek Pro (dry)', provider: 'deepseek', model: 'deepseek-v4-pro' },
    ],
    tasks: [{ id: 'task-1', prompt: 'Create a marker file proving the run worked.', verification, files: ['bench_artifact_task-1.txt'] }],
    runs_per_model: 3,
    ks: [1, 3],
    max_parallel_runs: 3,
    max_parallel_per_provider: 2,
  };

  const { id: jobId } = store.createBenchmarkJob(db, { project: 'benchqa', config });
  check('job created with id', Number.isInteger(jobId) && jobId > 0);

  // ── 2. Run the job end to end (dry-run egress — no spend) ──
  const fixedTs = '2026-06-20T00:00:00.000Z';
  const runResult = await exec.runBenchmarkJob(jobId, {
    db,
    projectRoot: repo,
    dryRun: true,
    dryRunResponder: routes.defaultDryRunResponder,
    clock: () => fixedTs,
  });
  check('runBenchmarkJob ok', runResult.ok === true, runResult.error || 'run failed');

  // ── 3. Read back the way the MCP tool / REST endpoint read it ──
  const job = store.getBenchmarkJob(db, jobId);
  check('job status completed', job.status === 'completed', `status=${job?.status}`);
  const results = job.results;
  check('results present', !!results);
  check('results mode api', results?.mode === 'api');
  check('methodology version stamped', results?.methodologyVersion === schema.BENCHMARK_METHODOLOGY_VERSION);
  check('perModel has 2 entries', results?.perModel?.length === 2, `len=${results?.perModel?.length}`);

  // ── 4. Per-model assertions: pass@k {k,value}, static health, cost, validity ──
  for (const m of (results?.perModel || [])) {
    const tag = m.label;
    check(`[${tag}] STATIC_RESULT_KEYS valid`, m._valid === true, JSON.stringify(m._validationErrors || []));
    const k1 = (m.pass_at_k || []).find((e) => e.k === 1);
    const k3 = (m.pass_at_k || []).find((e) => e.k === 3);
    check(`[${tag}] pass@1 present in {k,value} shape`, !!k1 && typeof k1.value === 'number');
    check(`[${tag}] pass@1 == 1 (all dry runs pass)`, k1 && k1.value === 1, `value=${k1?.value}`);
    check(`[${tag}] pass@3 present`, !!k3);
    check(`[${tag}] n=3 c=3`, k1 && k1.n === 3 && k1.c === 3, `n=${k1?.n} c=${k1?.c}`);
    check(`[${tag}] num_problems == 1`, m.num_problems === 1);
    check(`[${tag}] runs_passed 3/3`, m.runs_passed === 3 && m.runs_total === 3, `${m.runs_passed}/${m.runs_total}`);
    check(`[${tag}] static health: file modified`, (m.staticHealth?.files_modified || 0) >= 1, `files=${m.staticHealth?.files_modified}`);
    check(`[${tag}] static health: lines added`, (m.staticHealth?.lines_added || 0) >= 1, `+${m.staticHealth?.lines_added}`);
    check(`[${tag}] all outcomes clean_completion`, m.outcomes?.clean_completion === 3, JSON.stringify(m.outcomes));
  }

  // Anthropic model has a known rate (cost computed); DeepSeek too.
  const sonnet = results.perModel.find((m) => m.model === 'claude-sonnet-4-6');
  check('cost computed for known model', sonnet && sonnet.cost.totalUSD > 0, `cost=${sonnet?.cost?.totalUSD}`);
  check('tokens captured', sonnet && sonnet.tokens.total > 0, `tokens=${sonnet?.tokens?.total}`);

  // ── 5. Verdict + Pareto framing ──
  check('verdict present', !!results.verdict);
  check('verdict bestOverall pick', !!results.verdict?.picks?.bestOverall);
  check('verdict pareto frontier non-empty', (results.verdict?.pareto?.paretoOptimal?.length || 0) >= 1);

  // ── 6. Raw run records persisted (immutable run data) ──
  check('6 run records persisted', Array.isArray(job.runs) && job.runs.length === 6, `runs=${job.runs?.length}`);

  // ── 7. WORKTREE CLEANUP — no orphans (FAILURE CONDITION) ──
  const wtDir = join(repo, '.worktrees');
  const leftover = existsSync(wtDir) ? readdirSync(wtDir).filter((d) => d.startsWith('benchmark-')) : [];
  check('no leftover benchmark worktree dirs', leftover.length === 0, `leftover=${JSON.stringify(leftover)}`);
  const wtList = git(['worktree', 'list'], repo).split('\n').filter(Boolean);
  check('git worktree list shows only main', wtList.length === 1, `worktrees=${JSON.stringify(wtList)}`);

  // ── 8. Main tree untouched (artifact only ever lived in worktrees) ──
  check('main tree has no bench artifact', !existsSync(join(repo, 'bench_artifact_task-1.txt')));

  // Print the final assembled result shape verbatim for the completion report.
  const shape = {
    jobId,
    status: job.status,
    results: {
      methodologyVersion: results.methodologyVersion,
      mode: results.mode,
      dataset: results.dataset,
      runsPerModel: results.runsPerModel,
      ks: results.ks,
      verdict: results.verdict,
      perModel: results.perModel.map((m) => ({
        model: m.model, label: m.label, provider: m.provider,
        dataset: m.dataset, num_problems: m.num_problems,
        pass_at_k: m.pass_at_k, timestamp: m.timestamp,
        runs_passed: m.runs_passed, runs_total: m.runs_total,
        cost: m.cost, tokens: m.tokens, timing: m.timing,
        staticHealth: m.staticHealth, outcomes: m.outcomes,
      })),
    },
  };
  console.error('\n===== FINAL ASSEMBLED RESULT SHAPE (#3862) =====');
  console.error(JSON.stringify(shape, null, 2));
  console.error('===== END RESULT SHAPE =====\n');

  cleanupAll();
  done(true);
} catch (e) {
  cleanupAll();
  done(false, `unexpected error: ${e.stack || e.message}`);
}
