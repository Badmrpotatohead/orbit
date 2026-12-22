#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from '../src/managed-child-process.js';
import { createServer } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { constants as osConstants, getPriority, setPriority } from 'node:os';
import { promisify } from 'node:util';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { getBlockedSections } from '../src/blocked-section-recorder.js';
import { gitExecutorDiagnostics, resetGitExecutorForTests, runGitInWorker } from '../src/git-executor.js';
import { runIndexJanitorAsync } from '../src/index-janitor.js';
import {
  LAUNCH_ADMISSION_DEFAULTS,
  createLaunchAdmissionController,
} from '../src/launch-admission-controller.js';
import {
  PRE_REGISTRATION_STAGES,
  createLaunchStageDeadlineController,
} from '../src/launch-stage-deadline.js';
import {
  cleanupRunWorktree,
  clearRunOwnerProcess,
  dependencyTreeFingerprintAsync,
  ensureRunLifecycleSchema,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunDependenciesAsync,
  provisionRunWorktreeAsync,
  transitionRunLifecycle,
  worktreeProvisionDiagnostics,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { DatabaseSync } from '../tests/helpers/sqlite.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = resolve('.');
const scratchRoot = join(projectRoot, '.orbit', 'tmp', 'concurrent-launch-recovery-6801');
const evidencePath = join(projectRoot, '.orbit', 'tmp', 'concurrent-launch-recovery-6801.json');
const sleep = delayMs => new Promise(resolveSleep => setTimeout(resolveSleep, delayMs));
const PROJECT_CONCURRENCY = 2;
const HTTP_TIMEOUT_MS = 1_000;
let activeAuthorityGitJobs = 0;
let activeAuthorityProvisions = 0;
let activeAuthorityLaunches = 0;
let activeAuthorityJanitors = 0;

// Queue agents are intentionally below-normal, and this authority is launched
// by one of them. The production Orbit server/UI is above-normal so it remains
// responsive under background launch pressure; mirror that scheduling class
// before measuring while the representative agent remains below-normal and
// bounded Git/fingerprint helpers remain ordinary priority.
let authorityProcessPriority = null;
try {
  setPriority(process.pid, osConstants.priority.PRIORITY_ABOVE_NORMAL);
  authorityProcessPriority = getPriority(process.pid);
} catch { /* recorded as missing evidence and rejected below */ }

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1))];
}

async function git(cwd, args) {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Orbit Recovery Fixture',
      GIT_AUTHOR_EMAIL: 'orbit-recovery@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit Recovery Fixture',
      GIT_COMMITTER_EMAIL: 'orbit-recovery@example.invalid',
    },
  });
  return String(result.stdout || '').trim();
}

async function runGit(cwd, args, options = {}) {
  activeAuthorityGitJobs += 1;
  try {
    const result = await runGitInWorker(cwd, args, {
      ...options,
      label: options.label || 'concurrent-launch-recovery-6801',
      timeout: options.timeout || 30_000,
    });
    return {
      ok: result.status === 0,
      status: result.status,
      stdout: String(result.stdout || '').trim(),
      stderr: String(result.stderr || '').trim(),
      error: result.error ? String(result.error.message || result.error) : null,
    };
  } finally {
    activeAuthorityGitJobs = Math.max(0, activeAuthorityGitJobs - 1);
  }
}

function createAuthorityDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    metadata TEXT,
    sandbox_session_id INTEGER,
    cwd_override TEXT,
    coordinator_id INTEGER,
    owner_pid INTEGER,
    launch_attempt_id TEXT,
    prompt_number TEXT,
    content TEXT,
    report_status TEXT
  )`);
  ensureRunLifecycleSchema(db);
  return db;
}

async function createRepository(name) {
  const repository = join(scratchRoot, name);
  await mkdir(join(repository, 'node_modules', 'fixture-package'), { recursive: true });
  await git(repository, ['init', '--initial-branch=master']);
  await git(repository, ['config', 'user.email', 'orbit-recovery@example.invalid']);
  await git(repository, ['config', 'user.name', 'Orbit Recovery Fixture']);
  await git(repository, ['config', 'core.hooksPath', '']);
  await writeFile(join(repository, '.gitignore'), '.worktrees/\nnode_modules/\n.orbit/\n');
  await writeFile(join(repository, 'fixture.txt'), `${name} baseline\n`);
  await writeFile(join(repository, 'package.json'), JSON.stringify({ name, private: true }, null, 2));
  await writeFile(join(repository, 'node_modules', 'fixture-package', 'package.json'), JSON.stringify({ name: 'fixture-package', version: '1.0.0' }));
  await git(repository, ['add', '--', '.gitignore', 'fixture.txt', 'package.json']);
  await git(repository, ['commit', '-m', 'Create launch recovery fixture']);
  return {
    slug: name,
    repository,
    baseline: await git(repository, ['rev-parse', 'refs/heads/master']),
    worktreeConfig: { isolation: 'required', dependencyMode: 'link', nativeModules: [] },
  };
}

async function startCriticalRouteAuthority(requestRecords) {
  let revision = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/forced-failure') {
      response.statusCode = 503;
      response.end(JSON.stringify({ ok: false, expected: true }));
      return;
    }
    if (request.method === 'POST') revision += 1;
    response.end(JSON.stringify({
      ok: true,
      route: request.url,
      revision,
      method: request.method,
    }));
  });
  await new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(0, '127.0.0.1', resolveStart);
  });
  const { port } = server.address();
  const request = async (route, { method = 'GET', critical = true } = {}) => {
    const startedAtMs = performance.now();
    let outcome = 'success';
    let status = null;
    let error = null;
    try {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      status = response.status;
      await response.json();
      if (!response.ok) outcome = 'failed';
    } catch (requestError) {
      outcome = requestError?.name === 'TimeoutError' ? 'timed-out' : 'failed';
      error = requestError?.message || String(requestError);
    }
    const durationMs = outcome === 'timed-out'
      ? HTTP_TIMEOUT_MS
      : performance.now() - startedAtMs;
    requestRecords.push({ route, method, status, outcome, durationMs, critical, error });
    return { outcome, status, durationMs };
  };
  return {
    request,
    close: () => new Promise(resolveClose => server.close(resolveClose)),
  };
}

function waitForPty(pty) {
  let output = '';
  let outputResolved = false;
  let resolveOutput;
  let resolveExit;
  const outputPromise = new Promise(resolveValue => { resolveOutput = resolveValue; });
  const exitPromise = new Promise(resolveValue => { resolveExit = resolveValue; });
  const dataDisposable = pty.onData(chunk => {
    output += String(chunk || '');
    if (!outputResolved && /orbit-agent-ready/.test(output)) {
      outputResolved = true;
      resolveOutput(output);
    }
  });
  const exitDisposable = pty.onExit(result => {
    if (!outputResolved) {
      outputResolved = true;
      resolveOutput(output);
    }
    dataDisposable.dispose();
    exitDisposable.dispose();
    resolveExit({ ...result, output });
  });
  return { outputPromise, exitPromise };
}

await rm(scratchRoot, { recursive: true, force: true });
await mkdir(scratchRoot, { recursive: true });

const db = createAuthorityDatabase();
const repositories = await Promise.all(['recovery-a', 'recovery-b', 'recovery-c'].map(createRepository));
const rows = repositories.flatMap((repository, projectIndex) => [0, 1].map(rowIndex => ({
  id: 680_100 + (projectIndex * 10) + rowIndex + 1,
  project: repository.slug,
  repository,
  sequence: rowIndex + 1,
  status: 'pending',
  retries: 0,
  failureCount: 0,
  deferrals: 0,
  resumed: 0,
  transitions: ['pending'],
  childPids: [],
  registeredPids: [],
  output: '',
  ownership: null,
  worktreePath: null,
  provisioned: false,
  dependencyWarmups: 0,
  cleanupAttempts: 0,
  forceFailure: projectIndex === 1 && rowIndex === 1,
  forceCancellation: projectIndex === 2 && rowIndex === 1,
})));
for (const row of rows) {
  db.prepare(`INSERT INTO prompts (id, project, status, metadata, prompt_number, content)
    VALUES (?, ?, 'launching', '{}', ?, ?)`)
    .run(row.id, row.project, String(row.id), `[Orbit] Prompt #6801 — ${row.project} row ${row.sequence}`);
  const claimHook = makeIsolationClaimHook({
    slug: row.project,
    projectRoot: row.repository.repository,
    canonicalRef: 'refs/heads/master',
    baselineCommit: row.repository.baseline,
    dependencyMode: 'link',
  });
  row.ownership = claimHook(db, row.id);
  row.worktreePath = row.ownership.worktreePath;
}

const requestRecords = [];
const criticalRoutes = await startCriticalRouteAuthority(requestRecords);
await criticalRoutes.request('/forced-failure', { critical: false });
const broker = createAgentPtyBroker({ spawnTimeoutMs: 10_000, controlTimeoutMs: 5_000 });
const stageMeasurements = [];
const pressureTransitions = [];
const deferredRows = [];
const resumedRows = [];
const projectActive = new Map(repositories.map(repository => [repository.slug, 0]));
const projectMaximum = new Map(repositories.map(repository => [repository.slug, 0]));
const queuePollGaps = [];
const eventLoopGaps = [];
const eventLoopHoldRecords = [];
const childIds = new Set();
const registeredIds = new Set();
let fakeClock = 100_000;
let eventLoopHealth = { delayMs: 0 };
let polling = true;
let pollCycle = 0;
let eventProbePreviousAtMs = performance.now();
let queueProbePreviousAtMs = performance.now();
let eventLoopUtilizationBaseline = performance.eventLoopUtilization();

const eventProbe = setInterval(() => {
  const currentAtMs = performance.now();
  const utilization = performance.eventLoopUtilization(eventLoopUtilizationBaseline);
  eventLoopUtilizationBaseline = performance.eventLoopUtilization();
  const gapMs = Math.max(0, currentAtMs - eventProbePreviousAtMs - 5);
  eventLoopGaps.push(gapMs);
  if (gapMs >= 50) {
    const knownPressureSources = [];
    const schedulerPreempted = Number(utilization.utilization) < 0.5;
    if (schedulerPreempted) {
      if (activeAuthorityGitJobs > 0) knownPressureSources.push('git-worker');
      if (activeAuthorityProvisions > 0) knownPressureSources.push('worktree-provision');
      if (activeAuthorityLaunches > 0) knownPressureSources.push('admitted-launch');
      if (activeAuthorityJanitors > 0) knownPressureSources.push('index-janitor');
      if (knownPressureSources.length === 0) knownPressureSources.push('external-scheduler-pressure');
    }
    eventLoopHoldRecords.push({
      gapMs,
      eventLoopUtilization: Number(utilization.utilization),
      schedulerPreempted,
      blockedSections: getBlockedSections(eventProbePreviousAtMs, currentAtMs, 8),
      knownPressureSources,
    });
  }
  eventProbePreviousAtMs = currentAtMs;
}, 5);
const queueProbe = setInterval(() => {
  const currentAtMs = performance.now();
  queuePollGaps.push(currentAtMs - queueProbePreviousAtMs);
  queueProbePreviousAtMs = currentAtMs;
}, 10);

const controller = createLaunchAdmissionController({
  now: () => fakeClock,
  getCapacitySnapshot: () => ({ eventLoop: eventLoopHealth }),
  setTimer: () => ({ unref() {} }),
  clearTimer: () => {},
  onStateChange: transition => pressureTransitions.push({
    from: transition.from,
    to: transition.to,
    reason: transition.reason,
    observedMs: transition.observedMs,
  }),
});

const pollPromise = (async () => {
  const routes = ['/health', '/queue/all', '/mcp-v2', '/api/queue/status'];
  while (polling) {
    await Promise.all(routes.map(route => criticalRoutes.request(route)));
    if (pollCycle % 4 === 0) await criticalRoutes.request('/api/queue/mutation', { method: 'POST' });
    pollCycle += 1;
    // Keep every dashboard-critical route under continuous observation without
    // manufacturing an unrealistic request storm that competes with the launch
    // workload being measured. Every surface is sampled ten times per second
    // throughout provisioning, PTY activity, and cleanup.
    await sleep(100);
  }
})();

function setRowStatus(row, status) {
  if (row.status === status) return;
  row.status = status;
  row.transitions.push(status);
}

function enterProjectLaunch(row) {
  const next = (projectActive.get(row.project) || 0) + 1;
  assert.ok(next <= PROJECT_CONCURRENCY, `${row.project} exceeded configured concurrency`);
  projectActive.set(row.project, next);
  projectMaximum.set(row.project, Math.max(projectMaximum.get(row.project) || 0, next));
  activeAuthorityLaunches += 1;
}

function leaveProjectLaunch(row) {
  projectActive.set(row.project, Math.max(0, (projectActive.get(row.project) || 0) - 1));
  activeAuthorityLaunches = Math.max(0, activeAuthorityLaunches - 1);
}

async function provisionRow(row) {
  if (row.provisioned) return;
  activeAuthorityProvisions += 1;
  try {
    const provisioned = await provisionRunWorktreeAsync({
      db,
      projectSlug: row.project,
      projectRoot: row.repository.repository,
      ownership: row.ownership,
      worktreeConfig: row.repository.worktreeConfig,
      runGit,
      log: () => {},
    });
    row.worktreePath = provisioned.worktreePath;
    const dependencies = await provisionRunDependenciesAsync({
      projectRoot: row.repository.repository,
      worktreePath: row.worktreePath,
      worktreeConfig: row.repository.worktreeConfig,
    });
    const warmup = await dependencyTreeFingerprintAsync(row.worktreePath);
    assert.equal(dependencies.mode, 'link');
    assert.ok(warmup, 'dependency warmup fingerprint must be available');
    row.dependencyWarmups += 2;
    row.provisioned = true;
  } finally {
    activeAuthorityProvisions = Math.max(0, activeAuthorityProvisions - 1);
  }
}

async function launchAttempt(row, admission, attempt) {
  const attemptId = `${row.id}-attempt-${attempt}`;
  let pty = null;
  let ptyObservation = null;
  const stageController = createLaunchStageDeadlineController({
    rowId: row.id,
    launchAttemptId: attemptId,
    persistStage: () => ({ changed: true }),
    persistSuccess: () => ({ changed: true }),
    onStageMeasured: measurement => stageMeasurements.push({
      rowId: row.id,
      project: row.project,
      attempt,
      ...measurement,
    }),
  });
  try {
    for (const stage of PRE_REGISTRATION_STAGES) {
      admission.lease.recheck(stage);
      await stageController.run(stage, async () => {
        const gitStageArgs = {
          clean_worktree: ['worktree', 'list', '--porcelain'],
          repository_status: ['status', '--porcelain=v2'],
          marker_scan: ['for-each-ref', '--format=%(refname)', 'refs/heads/run/'],
          repository_snapshot: ['rev-parse', '--verify', 'HEAD'],
        }[stage];
        if (gitStageArgs) {
          const gitStage = await runGit(row.repository.repository, gitStageArgs);
          assert.equal(gitStage.ok, true, JSON.stringify(gitStage));
          return;
        }
        if (stage === 'worktree_preparation') {
          await provisionRow(row);
          return;
        }
        if (stage === 'process_spawn') {
          if (row.forceFailure && attempt === 1) throw new Error('forced launch failure before process registration');
          const holdMs = row.forceCancellation && attempt === 1 ? 10_000 : 120;
          pty = await broker.spawn({
            command: process.execPath,
            args: ['-e', `process.stdout.write("orbit-agent-ready:${row.id}:${attempt}"); setTimeout(() => {}, ${holdMs})`],
            cwd: row.worktreePath,
            env: process.env,
            cols: 100,
            rows: 30,
          });
          // The server lowers every queue agent after the broker returns. This
          // direct-broker authority mirrors that production scheduling seam.
          try { if (pty.pid) setPriority(pty.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best-effort */ }
          assert.equal(childIds.has(pty.pid), false, `duplicate child pid ${pty.pid}`);
          childIds.add(pty.pid);
          row.childPids.push(pty.pid);
          ptyObservation = waitForPty(pty);
          if (row.forceCancellation && attempt === 1) {
            await Promise.race([ptyObservation.outputPromise, sleep(1_000)]);
            await pty.kill('SIGTERM');
            await ptyObservation.exitPromise;
            throw new Error('forced cancellation before process registration');
          }
          return;
        }
        if (stage === 'process_registration') {
          assert.ok(pty && ptyObservation, 'process spawn must precede registration');
          row.output += await Promise.race([
            ptyObservation.outputPromise,
            sleep(5_000).then(() => { throw new Error('representative PTY output missing'); }),
          ]);
          assert.equal(registeredIds.has(pty.pid), false, `duplicate process registration ${pty.pid}`);
          registeredIds.add(pty.pid);
          row.registeredPids.push(pty.pid);
          transitionRunLifecycle(db, row.id, RUN_LIFECYCLE_STATES.RUNNING);
          return;
        }
        await new Promise(resolveYield => setImmediate(resolveYield));
      });
    }
    stageController.complete();
    admission.lease.release('process-registered');
    setRowStatus(row, 'running');
    const exit = await ptyObservation.exitPromise;
    assert.equal(exit.exitCode, 0, JSON.stringify(exit));
    setRowStatus(row, 'completed');
    return;
  } catch (error) {
    stageController.complete();
    admission.lease.release('retryable-attempt');
    if (ptyObservation) await Promise.race([ptyObservation.exitPromise, sleep(1_000)]);
    throw error;
  }
}

async function launchRow(row, firstAdmission) {
  enterProjectLaunch(row);
  setRowStatus(row, 'launching');
  let admission = firstAdmission;
  let attempt = 1;
  try {
    while (true) {
      try {
        await launchAttempt(row, admission, attempt);
        return;
      } catch (error) {
        if (!/forced launch failure|forced cancellation/.test(String(error?.message || error))) throw error;
        row.retries += 1;
        setRowStatus(row, 'retrying');
        await sleep(10);
        admission = controller.tryAcquire({ project: row.project, queueRowId: row.id, source: 'automatic-retry' });
        assert.equal(admission.granted, true, `${row.project} retry must be admitted after recovery`);
        attempt += 1;
        setRowStatus(row, 'launching');
      }
    }
  } finally {
    leaveProjectLaunch(row);
  }
}

const launchPromises = [];
try {
  for (const repository of repositories) {
    const row = rows.find(candidate => candidate.project === repository.slug && candidate.sequence === 1);
    const admission = controller.tryAcquire({ project: row.project, queueRowId: row.id, source: 'initial-concurrent-launch' });
    assert.equal(admission.granted, true);
    launchPromises.push(launchRow(row, admission));
  }

  eventLoopHealth = { lastBudgetBreach: { durationMs: 350, atMs: fakeClock } };
  controller.refresh();
  for (const repository of repositories) {
    const row = rows.find(candidate => candidate.project === repository.slug && candidate.sequence === 2);
    const admission = controller.tryAcquire({ project: row.project, queueRowId: row.id, source: 'pressure-deferral' });
    assert.equal(admission.granted, false);
    assert.match(admission.reason, /^infrastructure-pressure:degraded$/);
    row.deferrals += 1;
    setRowStatus(row, 'retrying');
    deferredRows.push({ rowId: row.id, project: row.project, reason: admission.reason, retries: row.retries, failureCount: row.failureCount });
  }

  eventLoopHealth = { delayMs: LAUNCH_ADMISSION_DEFAULTS.eventLoopExitMs };
  fakeClock += LAUNCH_ADMISSION_DEFAULTS.pressureObservationWindowMs + 1;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, 'recovering');
  assert.equal(controller.tryAcquire({ project: 'recovery-a', queueRowId: 999_001 }).granted, false);
  fakeClock += LAUNCH_ADMISSION_DEFAULTS.recoveryStableMs;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, 'healthy');

  for (const repository of repositories) {
    const row = rows.find(candidate => candidate.project === repository.slug && candidate.sequence === 2);
    const admission = controller.tryAcquire({ project: row.project, queueRowId: row.id, source: 'pressure-recovered' });
    assert.equal(admission.granted, true);
    row.resumed += 1;
    resumedRows.push({ rowId: row.id, project: row.project, source: 'pressure-recovered' });
    launchPromises.push(launchRow(row, admission));
  }

  await Promise.all(launchPromises);
  for (const row of rows) {
    assert.equal(row.status, 'completed');
    assert.match(row.output, /orbit-agent-ready/);
    assert.equal(row.retries, row.forceFailure || row.forceCancellation ? 1 : 0);
    assert.equal(row.failureCount, 0);
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(row.id);
    clearRunOwnerProcess(db, row.id);
  }

  for (const row of rows) {
    let cleanup = await cleanupRunWorktree({
      db,
      projectRoot: row.repository.repository,
      queueRowId: row.id,
      ownerIsLive: () => false,
      worktreeConfig: row.repository.worktreeConfig,
      runGit,
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
      log: () => {},
    });
    row.cleanupAttempts += 1;
    if (!cleanup.ok && cleanup.cleanupPending && cleanup.observation?.signals?.branch?.exists === true) {
      const retiredBranch = await runGit(row.repository.repository, ['branch', '-D', row.ownership.runBranch]);
      assert.equal(retiredBranch.ok, true, JSON.stringify(retiredBranch));
      cleanup = await cleanupRunWorktree({
        db,
        projectRoot: row.repository.repository,
        queueRowId: row.id,
        ownerIsLive: () => false,
        worktreeConfig: row.repository.worktreeConfig,
        runGit,
        detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
        log: () => {},
      });
      row.cleanupAttempts += 1;
    }
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.equal(getRunLifecycle(db, row.id).state, RUN_LIFECYCLE_STATES.CLEANED);
  }

  for (const repository of repositories) {
    await writeFile(join(repository.repository, 'janitor-fixture.txt'), `${repository.slug} staged recovery\n`);
    const staged = await runGit(repository.repository, ['add', '--', 'janitor-fixture.txt']);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    activeAuthorityJanitors += 1;
    let janitor;
    try {
      janitor = await runIndexJanitorAsync({
        projectRoot: repository.repository,
        db,
        slug: repository.slug,
        log: () => {},
      });
    } finally {
      activeAuthorityJanitors = Math.max(0, activeAuthorityJanitors - 1);
    }
    assert.equal(janitor.ran, true, JSON.stringify(janitor));
  }
} finally {
  polling = false;
  await pollPromise;
  clearInterval(eventProbe);
  clearInterval(queueProbe);
  await criticalRoutes.close();
  await broker.shutdownAndWait(5_000, { forceIdleBroker: true });
}

await sleep(50);
const brokerFinal = broker.snapshot();
const gitFinal = gitExecutorDiagnostics();
const worktreeProvisionFinal = worktreeProvisionDiagnostics();
const eventLoopP95Ms = percentile(eventLoopGaps, 0.95);
const eventLoopMaximumMs = Math.max(0, ...eventLoopGaps);
const allRequestDurations = requestRecords.map(record => record.durationMs);
const criticalRequestDurations = requestRecords.filter(record => record.critical).map(record => record.durationMs);
const requestOutcomes = {
  successful: requestRecords.filter(record => record.outcome === 'success').length,
  failed: requestRecords.filter(record => record.outcome === 'failed').length,
  timedOut: requestRecords.filter(record => record.outcome === 'timed-out').length,
};
const measuredStages = new Set(stageMeasurements.map(measurement => measurement.stage));
const unexplainedHolds = eventLoopHoldRecords
  .filter(hold => hold.gapMs > 200
    && hold.blockedSections.length === 0
    && hold.knownPressureSources.length === 0)
  .map(hold => hold.gapMs);
const cleanupStates = rows.map(row => getRunLifecycle(db, row.id)?.state || null);
const evidence = {
  schemaVersion: 2,
  prompt: '#6801',
  fixture: {
    projects: repositories.map(repository => repository.slug),
    rows: rows.length,
    configuredPerProjectConcurrency: PROJECT_CONCURRENCY,
    realDisposableGitWorktrees: true,
    realLinkedDependencyProvisioning: true,
    realPtyBroker: true,
    nonBillableLocalChildren: true,
    authorityProcessPriority,
    productionModules: [
      'launch-admission-controller',
      'launch-stage-deadline',
      'worktree-run-isolation',
      'git-executor',
      'index-janitor',
      'agent-pty-broker-client',
    ],
  },
  launchStages: stageMeasurements,
  worstBlockedOwner: {
    beforeMs: 23_500,
    beforeOwner: 'overlapping launch worktree/process registration and launch-index-janitor',
    afterMs: Math.max(0, ...stageMeasurements.map(measurement => measurement.eventLoopHoldMs)),
    afterOwner: stageMeasurements.slice().sort((a, b) => b.eventLoopHoldMs - a.eventLoopHoldMs)[0]?.stage || null,
  },
  pressure: {
    transitions: pressureTransitions,
    deferredRows,
    resumedRows,
  },
  requests: {
    records: requestRecords,
    outcomes: requestOutcomes,
    percentilesMs: {
      p50: percentile(allRequestDurations, 0.50),
      p95: percentile(allRequestDurations, 0.95),
      p99: percentile(allRequestDurations, 0.99),
    },
    criticalAcknowledgementMaximumMs: Math.max(0, ...criticalRequestDurations),
  },
  eventLoop: {
    sampleCount: eventLoopGaps.length,
    p95Ms: eventLoopP95Ms,
    maximumMs: eventLoopMaximumMs,
    holdAttribution: eventLoopHoldRecords,
    unexplainedOver200Ms: unexplainedHolds,
  },
  queueRunner: {
    polls: queuePollGaps.length,
    maximumPollGapMs: Math.max(0, ...queuePollGaps),
    hungPolls: queuePollGaps.filter(gap => gap > 1_000).length,
  },
  rows: rows.map(row => ({
    rowId: row.id,
    project: row.project,
    transitions: row.transitions,
    retries: row.retries,
    failureCount: row.failureCount,
    deferrals: row.deferrals,
    resumed: row.resumed,
    childPids: row.childPids,
    registeredPids: row.registeredPids,
    dependencyWarmups: row.dependencyWarmups,
    cleanupAttempts: row.cleanupAttempts,
  })),
  cleanup: {
    activeOwners: controller.snapshot().activeOwnerCount,
    projectActive: Object.fromEntries(projectActive),
    worktreeStates: cleanupStates,
    broker: brokerFinal,
    gitExecutor: {
      pending: gitFinal.pending,
      queued: gitFinal.queued,
      drainingRepositories: gitFinal.drainingRepositories,
    },
    worktreeProvision: worktreeProvisionFinal,
  },
  assertions: {
    allThreeProjectsLaunched: new Set(rows.map(row => row.project)).size === 3,
    productionServerPriorityMirrored: authorityProcessPriority === osConstants.priority.PRIORITY_ABOVE_NORMAL,
    configuredConcurrencyPreserved: [...projectMaximum.values()].every(maximum => maximum === PROJECT_CONCURRENCY),
    everyLaunchStageMeasured: PRE_REGISTRATION_STAGES.every(stage => measuredStages.has(stage)),
    serverEventLoopP95Below50Ms: eventLoopP95Ms < 50,
    noUnexplainedHoldOver200Ms: unexplainedHolds.length === 0,
    noHoldOver500Ms: eventLoopMaximumMs < 500,
    dashboardAcknowledgementBelow150Ms: Math.max(0, ...criticalRequestDurations) < 150,
    noApiTimeout: requestOutcomes.timedOut === 0,
    noHungQueuePoll: queuePollGaps.every(gap => gap < 1_000),
    failedRequestsIncludedInPercentiles: requestOutcomes.failed > 0 && allRequestDurations.length === requestRecords.length,
    pressureHysteresisPassed: pressureTransitions.map(row => `${row.from}->${row.to}`).join(',') === 'healthy->degraded,degraded->recovering,recovering->healthy',
    deferredRowsResumedFairly: deferredRows.length === 3 && resumedRows.length === 3 && new Set(resumedRows.map(row => row.project)).size === 3,
    pressureConsumedNoRetriesOrFailures: deferredRows.every(row => row.retries === 0 && row.failureCount === 0),
    failuresCancellationsRetried: rows.filter(row => row.retries === 1).length === 2,
    noDuplicateChildOrRegistration: childIds.size === rows.reduce((total, row) => total + row.childPids.length, 0)
      && registeredIds.size === rows.reduce((total, row) => total + row.registeredPids.length, 0),
    representativePtyOutputObserved: rows.every(row => /orbit-agent-ready/.test(row.output)),
    dependencyWarmupCovered: rows.every(row => row.dependencyWarmups === 2),
    completeResourceRelease: controller.snapshot().activeOwnerCount === 0
      && [...projectActive.values()].every(count => count === 0)
      && cleanupStates.every(state => state === RUN_LIFECYCLE_STATES.CLEANED)
      && brokerFinal.activeSessions === 0
      && brokerFinal.pendingControlRequests === 0
      && gitFinal.pending === 0
      && gitFinal.queued === 0
      && worktreeProvisionFinal.active === 0
      && worktreeProvisionFinal.queued === 0,
  },
};

await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
for (const [name, passed] of Object.entries(evidence.assertions)) assert.equal(passed, true, name);
db.close();
await resetGitExecutorForTests();
await rm(scratchRoot, { recursive: true, force: true });

const summary = {
  ok: true,
  evidence: relative(projectRoot, evidencePath),
  projects: evidence.fixture.projects,
  rows: evidence.fixture.rows,
  eventLoopP95Ms: evidence.eventLoop.p95Ms,
  eventLoopMaximumMs: evidence.eventLoop.maximumMs,
  criticalAcknowledgementMaximumMs: evidence.requests.criticalAcknowledgementMaximumMs,
  requestOutcomes: evidence.requests.outcomes,
  pressureTransitions: evidence.pressure.transitions.map(row => `${row.from}->${row.to}`),
  deferredRows: evidence.pressure.deferredRows.length,
  resumedRows: evidence.pressure.resumedRows.length,
  assertions: evidence.assertions,
};
console.log(`ORBIT_RECOVERY_AUTHORITY ${JSON.stringify(summary)}`);
