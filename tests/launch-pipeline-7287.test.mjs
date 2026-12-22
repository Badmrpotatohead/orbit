import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { createLaunchStageDeadlineController, resolveLaunchStageTimeoutMs, createEventLoopHoldProbe } from '../src/launch-stage-deadline.js';
import { createLaunchHealthProgress } from '../src/launch-health-progress.js';
import { resolveLaunchStageHistoryBudget, recordLaunchStageTimeoutObservation, settleLaunchStageTimeoutObservation } from '../src/launch-stage-history.js';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'launch-7287-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_SANDBOX = '1';
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: join(root, 'projects'), projects: {}, settings: {} }));

test('blocked timers cannot turn an over-budget stage into success', async () => {
  let now = 0;
  const evidence = [];
  const measured = [];
  const controller = createLaunchStageDeadlineController({ rowId: 1, launchAttemptId: 'blocked',
    nowMs: () => now, persistStage: () => true, persistTimeout: value => evidence.push(value),
    setTimer: () => 1, clearTimer: () => {}, createHoldProbe: () => ({ stop: () => now }),
    resolveBudget: () => ({ timeoutMs: 64000 }), loadFactor: 3, attempt: 8,
    onStageMeasured: value => measured.push(value),
  });
  await assert.rejects(controller.run('prompt_preparation', () => { now = 30100; }), error => {
    assert.equal(error.timeoutMs, 30000);
    assert.equal(error.elapsedMs, 30100);
    assert.equal(error.eventLoopHoldMs, 30100);
    return error.code === 'LAUNCH_STAGE_TIMEOUT';
  });
  assert.equal(evidence.length, 1);
  assert.equal(measured[0].outcome, 'timeout');
  assert.equal(evidence[0].hardCapMs, 30000);
});

test('enter-only stages are measured and cannot bypass a blocked deadline', async () => {
  let now = 0;
  const measured = [];
  const controller = createLaunchStageDeadlineController({ rowId: 2, launchAttemptId: 'entered',
    nowMs: () => now, persistStage: () => true, setTimer: () => 1, clearTimer: () => {},
    createHoldProbe: () => ({ stop: () => now }), onStageMeasured: value => measured.push(value),
  });
  await controller.enter('prompt_preparation');
  now = 30100;
  await assert.rejects(controller.enter('session_bootstrap'), { code: 'LAUNCH_STAGE_TIMEOUT' });
  assert.equal(measured[0].stage, 'prompt_preparation');
  assert.equal(measured[0].outcome, 'timeout');
});

test('settled timeout history retains hold evidence without widening budgets', () => {
  const db = new Database(':memory:');
  const identity = { nodeId: 'node', projectId: 'fixture', projectRoot: root, filesystemClass: 'local',
    stage: 'prompt_preparation', queueRowId: 1, launchAttemptId: 'one', observationId: 'one' };
  recordLaunchStageTimeoutObservation(db, { ...identity, budgetMs: 64000, hardCapMs: 180000, elapsedMs: 65000, eventLoopHoldMs: 3000 });
  settleLaunchStageTimeoutObservation(db, { ...identity, operationSettled: true });
  const budget = resolveLaunchStageHistoryBudget(db, { ...identity, baseMs: 30000, loadFactor: 3, hardCapMs: 180000 });
  assert.equal(budget.timeoutMs, 30000);
  assert.equal(budget.source, 'fixed-base');
  assert.equal(resolveLaunchStageTimeoutMs('prompt_preparation', { attempt: 99, loadFactor: 3 }), 30000);
  assert.equal(db.prepare('SELECT event_loop_hold_ms FROM launch_stage_timeout_observations').get().event_loop_hold_ms, 3000);
  db.close();
});

test('launch progress cannot reset the continuous HTTP failure window', async () => {
  const { shouldRestartForHealthFailure } = await import('../src/server-manager.js');
  const progress = createLaunchHealthProgress();
  const owner = {};
  progress.reset(owner);
  progress.observe(owner, { type: 'orbit-launch-progress', phase: 'launch:prompt_preparation' });
  assert.equal(progress.consume(), true);
  assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: null, now: 1000000 }), false);
  for (let failure = 1; failure <= 8; failure++) {
    assert.equal(progress.consume(), false);
    assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: 0, now: failure * 2500 }), failure === 8);
  }
  progress.reset({});
  assert.equal(progress.observe(owner, { type: 'orbit-launch-progress', phase: 'launch:process_spawn' }), false);
  assert.equal(progress.consume(), false);
});

test('two concurrent worker preparations preserve claim results and serve the event loop', async () => {
  const { runLaunchWorkerTask } = await import('../src/launch-worker-tasks.js');
  const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '--initial-branch=master']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@orbit.local', 'commit', '--allow-empty', '-m', 'fixture']);
  const dbPath = join(root, 'fixture.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, started_at TEXT, completed_at TEXT, commit_verified_hash TEXT, reported_commit_hash TEXT)');
  db.close();
  const projectEntry = { path: repo, settings: { worktree: { enabled: true, dependencyMode: 'none', canonicalBranch: 'master' } } };
  let turns = 0;
  const timer = setInterval(() => turns++, 5);
  const hold = createEventLoopHoldProbe();
  const started = performance.now();
  try {
    const claims = await Promise.all([1, 2].map(id => runLaunchWorkerTask('prepare-claim', {
      dbPath, projectRoot: repo, projectEntry, candidateRow: { id },
    })));
    assert.equal(claims[0].baselineCommit, claims[1].baselineCommit);
    assert.equal(claims[0].queueRowId, 1);
    assert.equal(claims[1].queueRowId, 2);
    assert.ok(turns > 0);
    assert.ok(performance.now() - started < 25000);
    assert.ok(hold.stop() < 250, 'worker launch must not hold the server loop');
    await runLaunchWorkerTask('stranded-work', { dbPath, projectRoot: repo, slug: 'fixture' });
    const recovery = await runLaunchWorkerTask('recover-row', { dbPath, projectRoot: repo, queueRowId: 1, slug: 'fixture' });
    assert.equal(recovery.value.ok, true);
    const preamble = await runLaunchWorkerTask('preamble', { projectConfig: projectEntry, projectPath: repo, projectSlug: 'fixture', runner: 'codex', promptContent: 'fix a bug' });
    assert.equal(preamble.canonicalBranch, 'master');
    const bootstrap = await runLaunchWorkerTask('bootstrap-write', { kind: 'codex', args: [{ projectRoot: repo, projectSlug: 'fixture', mode: 'disabled' }] });
    assert.ok(bootstrap);
    const hash = await runLaunchWorkerTask('token-hash', { token: 'fixture-token' });
    assert.equal(await runLaunchWorkerTask('token-compare', { token: 'fixture-token', hash }), true);
    assert.equal(await runLaunchWorkerTask('token-compare', { token: 'wrong-token', hash }), false);
  } finally {
    clearInterval(timer);
    hold.stop();
    await resetScanExecutorForTests();
  }
});

// #7327 — the second half of #7287: prompt_preparation, process_spawn,
// session_bootstrap, process_tree_authority, codex_hook_trust and agent_trust
// were only MEASURED by #7287, never moved off the server thread. These four
// tasks are what that follow-up actually offloaded: agent trust seeding
// (sync fs + a synchronous `claude --version` child process for the Claude
// adapter), Codex hook pre-trust (sync fs + sha256 hashing), the PTY
// pre-commit guard install (sync fs), and the Claude PTY launch capture
// (a JSON file write sized to the whole composed prompt).
test('agent-trust, codex-hook-trust, pty-git-guard and pty-capture-write run off the server thread', async () => {
  const { runLaunchWorkerTask } = await import('../src/launch-worker-tasks.js');
  const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
  let turns = 0;
  const timer = setInterval(() => turns++, 5);
  const hold = createEventLoopHoldProbe();
  try {
    // agent-trust (antigravity adapter — pure sync fs, no subprocess)
    const trustHome = mkdtempSync(join(root, 'agent-trust-home-'));
    const trustProject = mkdtempSync(join(root, 'agent-trust-project-'));
    const trust = await runLaunchWorkerTask('agent-trust', { agent: 'antigravity', dir: trustProject, homeDir: trustHome });
    assert.equal(trust.status, 'trusted');
    assert.ok(existsSync(join(trustHome, '.gemini', 'antigravity-cli', 'settings.json')));
    const trustAgain = await runLaunchWorkerTask('agent-trust', { agent: 'antigravity', dir: trustProject, homeDir: trustHome });
    assert.equal(trustAgain.status, 'already_trusted');

    // codex-hook-trust — no hooks.json present is a fast, well-defined no-op.
    const codexHome = mkdtempSync(join(root, 'codex-home-'));
    const codexWorktree = mkdtempSync(join(root, 'codex-worktree-'));
    const hookResult = await runLaunchWorkerTask('codex-hook-trust', { worktreePath: codexWorktree, codexHome });
    assert.equal(hookResult.ok, true);
    assert.equal(hookResult.changed, false);

    // pty-git-guard — installs the pre-commit guard hook into a common Git dir.
    const commonGitDir = mkdtempSync(join(root, 'pty-git-dir-'));
    const guardResult = await runLaunchWorkerTask('pty-git-guard', { commonGitDir });
    assert.equal(guardResult.installed, true);
    assert.equal(guardResult.action, 'created');
    const hookPath = join(commonGitDir, 'hooks', 'pre-commit');
    assert.ok(existsSync(hookPath));
    assert.match(readFileSync(hookPath, 'utf8'), /git diff --cached --name-only/);
    const guardAgain = await runLaunchWorkerTask('pty-git-guard', { commonGitDir });
    assert.equal(guardAgain.action, 'noop');

    // pty-capture-write — JSON capture of the composed prompt payload.
    const captureProject = mkdtempSync(join(root, 'pty-capture-project-'));
    const capture = await runLaunchWorkerTask('pty-capture-write', {
      projectRoot: captureProject, queueRowId: 4242, effectiveContent: 'fixture prompt body',
      encodedWrapperLength: 128, compositionMetadata: { totalBytes: 20 },
    });
    assert.ok(capture.path.replace(/\\/g, '/').endsWith('/.orbit/runs/4242.claude-pty-payload.json'));
    const capturedPayload = JSON.parse(readFileSync(capture.path, 'utf8'));
    assert.equal(capturedPayload.queueRowId, 4242);
    assert.equal(capturedPayload.effectiveContent, 'fixture prompt body');

    assert.ok(turns > 0);
    assert.ok(hold.stop() < 250, 'worker-backed pretrust/guard/capture tasks must not hold the server loop');
  } finally {
    clearInterval(timer);
    hold.stop();
    await resetScanExecutorForTests();
  }
});
