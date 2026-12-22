// Isolated stage harness, not a production agent launch. Compare the reviewed
// operations on the calling thread with two concurrent calls through the worker.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from '../src/managed-child-process.js';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { createEventLoopHoldProbe } from '../src/launch-stage-deadline.js';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/measure-7287-'));
const repo = join(root, 'repo');
mkdirSync(repo);
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_SANDBOX = '1';
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {} }));
const git = args => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, windowsHide: true, stdio: 'pipe' });
git(['init', '--initial-branch=master']);
git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@orbit.local', 'commit', '--allow-empty', '-m', 'fixture']);
const dbPath = join(root, 'fixture.db');
const db = new Database(dbPath);
db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, started_at TEXT, completed_at TEXT, commit_verified_hash TEXT, reported_commit_hash TEXT)');
const projectEntry = { path: repo, settings: { worktree: { enabled: true, dependencyMode: 'none', canonicalBranch: 'master' } } };
const { prepareRunClaimContextAsync } = await import('../src/worktree-run-isolation.js');
const { recoverQueueRowBeforeClaim } = await import('../src/worktree-recovery-spine.js');
const { captureLaunchStrandedWork } = await import('../src/launch-stranded-work.js');
const { prepareLaunchPreambleInputs } = await import('../src/launch-preamble-inputs.js');
const { resolveHarnessRoute } = await import('../src/agent-harness-runtime.js');
const { writeBootstrapConfig } = await import('../src/orbit-session-bootstrap-runtime.js');
const { runLaunchWorkerTask } = await import('../src/launch-worker-tasks.js');
const { resetScanExecutorForTests } = await import('../src/scan-executor.js');

const claim = { projectRoot: repo, projectEntry, candidateRow: { id: 1 } };
const recovery = { projectRoot: repo, queueRowId: 1, slug: 'fixture' };
const stranded = { projectRoot: repo, slug: 'fixture' };
const preamble = { projectConfig: projectEntry, projectPath: repo, projectSlug: 'fixture', runner: 'codex', promptContent: 'Fix a bug' };
const harness = { requestedHarness: 'codex', provider: 'openai', cwd: repo,
  inspectOptions: { configuredPath: process.execPath, force: true, home: root, env: { ...process.env, HOME: root, USERPROFILE: root } } };
const bootstrap = { kind: 'codex', args: [{ projectRoot: repo, projectSlug: 'fixture', mode: 'disabled' }] };
const stages = [
  ['stranded-work', 25000, () => captureLaunchStrandedWork({ ...stranded, db }), () => runLaunchWorkerTask('stranded-work', { ...stranded, dbPath })],
  ['prepare-claim', 25000, () => prepareRunClaimContextAsync({ ...claim, db }), () => runLaunchWorkerTask('prepare-claim', { ...claim, dbPath })],
  ['recover-row-before-claim', 25000, () => recoverQueueRowBeforeClaim({ ...recovery, db }), () => runLaunchWorkerTask('recover-row', { ...recovery, dbPath })],
  ['runner_selected', 5000, () => resolveHarnessRoute(harness), () => runLaunchWorkerTask('harness', harness)],
  ['prompt_preparation', 5000, () => prepareLaunchPreambleInputs(preamble), () => runLaunchWorkerTask('preamble', preamble)],
  ['session_bootstrap', 6000, async () => { await bcrypt.hash('fixture-token', 10); return writeBootstrapConfig(bootstrap); }, async () => { await runLaunchWorkerTask('token-hash', { token: 'fixture-token' }); return runLaunchWorkerTask('bootstrap-write', bootstrap); }],
];
async function measure(operation) {
  const hold = createEventLoopHoldProbe();
  const start = performance.now();
  await operation();
  return { elapsedMs: Math.round(performance.now() - start), eventLoopHoldMs: hold.stop() };
}
const report = { scope: 'Isolated stage operations on a tiny repository; direct calling-thread baseline and two concurrent worker calls. No production HTTP routes or agents exercised.', stages: [] };
try {
  for (const [stage, budgetMs, direct, worker] of stages) {
    const before = await measure(() => Promise.all([direct(), direct()]));
    const after = await measure(() => Promise.all([worker(), worker()]));
    report.stages.push({ stage, budgetMs, before, after });
    assert.ok(after.elapsedMs < budgetMs, `${stage} exceeded its original budget`);
    assert.ok(after.eventLoopHoldMs < 250, `${stage} blocked the calling thread`);
  }
  const output = 'context/performance/launch-pipeline-7287.json';
  mkdirSync('context/performance', { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  db.close();
  await resetScanExecutorForTests();
}
