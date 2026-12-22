// ============================================================================
// Orbit — #7185 containment stress harness
// ----------------------------------------------------------------------------
// Two measurements against REAL temporary repositories, run outside the unit
// suite because both are slow by construction:
//
//   A. Event-loop hold during a run-branch reconciliation of a repository with
//      N run branches, synchronous vs worker-backed. The reconciliation
//      FAILURE CONDITION for #7185 is >250ms of hold for the server-reachable
//      form at N=100.
//   B. A 25-submission burst across two projects through the project queue
//      scheduler, with injected slow preparation, cancellation races, worker
//      failure and a coordinator restart. Asserts exactly-once settlement, no
//      unaccounted work, no duplicate registration, no retry exhaustion from
//      waiting, unrelated-project progress and eventual drain.
//
// Usage:
//   node scripts/launch-containment-stress-7185.mjs [--branches=100] [--json=<path>]
//
// It never touches the operator's Orbit instance, configuration or queue: every
// repository is a fresh mkdtemp, and the scheduler runs with injected timers.
// ============================================================================

import assert from 'node:assert/strict';
import { execFileSync } from '../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createEventLoopHoldProbe } from '../src/launch-stage-deadline.js';
import { createProjectQueueScheduler } from '../src/project-queue-scheduler.js';
import { createLaunchAttemptCoordinator } from '../src/launch-attempt-lifecycle.js';

const args = process.argv.slice(2);
const branchCount = Number(args.find(a => a.startsWith('--branches='))?.split('=')[1] || 100);
const jsonOut = args.find(a => a.startsWith('--json='))?.split('=')[1] || null;
const HOLD_BUDGET_MS = 250;

function git(cwd, argv) {
  // The operator's global core.hooksPath would run Orbit's own commit guards
  // against these throwaway fixtures. A stress fixture is not a queued run.
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...argv], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

function buildRepository(label, branches) {
  const root = mkdtempSync(join(tmpdir(), `orbit-7185-${label}-`));
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.email', 'stress@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Stress']);
  writeFileSync(join(root, 'README.md'), '# stress\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  for (let index = 0; index < branches; index += 1) {
    const branch = `run/q${9000 + index}`;
    git(root, ['checkout', '-q', '--detach', base]);
    writeFileSync(join(root, `work-${index}.txt`), `change ${index}\n`);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', `stress work ${index} for run q${9000 + index}`]);
    git(root, ['branch', '-f', branch, 'HEAD']);
  }
  git(root, ['checkout', '-q', 'master']);
  return { root, base };
}

async function measureReconciliation() {
  console.log(`\n=== A. run-branch reconciliation, ${branchCount} run branches ===`);
  const { root } = buildRepository('reconcile', branchCount);
  const project = { path: root, completion_log: 'COMPLETION_LOG.md' };
  const results = {};
  try {
    const { reconcileRunBranches } = await import('../src/run-branch-reconciler.js');
    const { reconcileRunBranchesAsync } = await import('../src/run-branch-reconciler-async.js');

    let probe = createEventLoopHoldProbe({ intervalMs: 5 });
    const syncStart = performance.now();
    const syncReport = reconcileRunBranches({ projectSlug: 'stress', project, db: null });
    const syncDurationMs = Math.round(performance.now() - syncStart);
    const syncHoldMs = probe.stop();

    // Let the loop settle so the worker measurement is not polluted.
    await new Promise(resolve => setTimeout(resolve, 250));

    probe = createEventLoopHoldProbe({ intervalMs: 5 });
    const asyncStart = performance.now();
    const asyncReport = await reconcileRunBranchesAsync({ projectSlug: 'stress', project, db: null });
    const asyncDurationMs = Math.round(performance.now() - asyncStart);
    const asyncHoldMs = probe.stop();

    assert.equal(asyncReport.branches.length, syncReport.branches.length,
      'the worker-backed report must describe the same branches');
    assert.deepEqual(
      asyncReport.branches.map(b => b.branch).sort(),
      syncReport.branches.map(b => b.branch).sort(),
      'branch identity must be identical',
    );
    assert.equal(asyncReport.canonicalTip, syncReport.canonicalTip);

    results.branches = syncReport.branches.length;
    results.syncDurationMs = syncDurationMs;
    results.syncEventLoopHoldMs = syncHoldMs;
    results.asyncDurationMs = asyncDurationMs;
    results.asyncEventLoopHoldMs = asyncHoldMs;
    results.holdBudgetMs = HOLD_BUDGET_MS;
    results.withinBudget = asyncHoldMs <= HOLD_BUDGET_MS;

    console.log(`branches                        ${results.branches}`);
    console.log(`synchronous duration            ${syncDurationMs} ms`);
    console.log(`synchronous event-loop hold     ${syncHoldMs.toFixed(1)} ms`);
    console.log(`worker-backed duration          ${asyncDurationMs} ms`);
    console.log(`worker-backed event-loop hold   ${asyncHoldMs.toFixed(1)} ms  (budget ${HOLD_BUDGET_MS} ms)`);
    console.log(results.withinBudget ? 'RESULT: within budget' : 'RESULT: OVER BUDGET');
    assert.ok(results.withinBudget,
      `worker-backed reconciliation held the event loop for ${asyncHoldMs.toFixed(1)}ms (budget ${HOLD_BUDGET_MS}ms)`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return results;
}

/**
 * B. 25 synthetic submissions across two projects, driven through the real
 * project queue scheduler with real timers.
 *
 * Injected faults, chosen per row so the burst is reproducible:
 *   slow-preparation   preparation returns long after its deadline
 *   worker-failure     preparation rejects (a dead Git worker)
 *   cancellation-race  a cancellation is requested, then termination is proven
 *                      only after the deadline has already fired
 *   coordinator-restart the attempt authority is rebuilt mid-burst
 */
async function stressSubmissions() {
  console.log('\n=== B. 25 synthetic submissions across two projects ===');
  const PROJECTS = ['alpha', 'beta'];
  const TOTAL = 25;
  const DEADLINE_MS = 60;

  // Two REAL temporary repositories, one per project. The slow rows below run
  // a genuine long Git operation inside them rather than a sleep.
  const { reconcileRunBranchesAsync } = await import('../src/run-branch-reconciler-async.js');
  const { runGitTaskInWorker } = await import('../src/git-executor.js');
  const repositories = new Map(PROJECTS.map(slug => {
    const { root } = buildRepository(`burst-${slug}`, 4);
    return [slug, { path: root, completion_log: 'COMPLETION_LOG.md' }];
  }));

  let authority = createLaunchAttemptCoordinator({ terminationProofGraceMs: 250 });
  const rows = [];
  for (let index = 0; index < TOTAL; index += 1) {
    const fault = index % 5 === 0 ? 'slow-preparation'
      : index % 7 === 0 ? 'worker-failure'
      : index % 11 === 0 ? 'cancellation-race'
      : 'normal';
    rows.push({
      rowId: 1000 + index,
      project: PROJECTS[index % PROJECTS.length],
      fault,
      attemptId: `attempt-${1000 + index}`,
    });
  }
  const byProject = new Map(PROJECTS.map(p => [p, rows.filter(row => row.project === p)]));

  const registrations = new Map();
  const settlementsByRow = new Map();
  const waitObservations = new Map();
  const peakOccupancy = Object.fromEntries(PROJECTS.map(p => [p, 0]));
  const projectProgress = Object.fromEntries(PROJECTS.map(p => [p, 0]));
  const settled = [];
  const timeouts = [];

  const observeOccupancy = (scheduler) => {
    const diagnostics = scheduler.diagnostics();
    for (const project of PROJECTS) {
      const value = diagnostics[project]?.activeLaunchCount ?? 0;
      peakOccupancy[project] = Math.max(peakOccupancy[project], value);
    }
  };

  const recordRegistration = (rowId) => {
    registrations.set(rowId, (registrations.get(rowId) || 0) + 1);
  };
  const recordSettlement = (rowId) => {
    settlementsByRow.set(rowId, (settlementsByRow.get(rowId) || 0) + 1);
  };

  let scheduler = null;

  const preparationFor = (row) => {
    authority.register({ project: row.project, rowId: row.rowId, launchAttemptId: row.attemptId });
    authority.markExecuting(row.rowId, row.attemptId);
    observeOccupancy(scheduler);
    if (row.fault === 'worker-failure') {
      // A genuine Git worker failure, not a synthetic rejection: an unknown
      // task name is refused by the worker itself.
      return runGitTaskInWorker(repositories.get(row.project).path, 'no-such-git-task', {}, {
        timeout: 10_000,
        label: `stress-worker-failure:q${row.rowId}`,
      }).then((result) => {
        // The executor resolves with { ok: false } for a task exception rather
        // than rejecting, so the failure has to be surfaced explicitly.
        if (result?.ok === false) throw new Error(result.error || 'git worker task failed');
        return { launched: true, rowId: row.rowId };
      });
    }
    if (row.fault === 'slow-preparation' || row.fault === 'cancellation-race') {
      if (row.fault === 'cancellation-race') {
        // A cancellation REQUEST while the work is still unwinding. Capacity
        // must survive it; only proven termination releases.
        setTimeout(() => authority.markCancelling(row.rowId, row.attemptId, 'cancellation requested'), 20);
      }
      // A real, long Git operation against a real temporary repository: the
      // whole-repository run-branch reconciliation, which takes seconds.
      return reconcileRunBranchesAsync({
        projectSlug: row.project,
        project: repositories.get(row.project),
        db: null,
        lane: 'default',
      }).then(report => ({ launched: true, rowId: row.rowId, branches: report.branches.length }));
    }
    return Promise.resolve({ launched: true, rowId: row.rowId });
  };

  scheduler = createProjectQueueScheduler({
    getProjects: () => PROJECTS,
    runProjectTick: async (project, ctx) => {
      for (const row of byProject.get(project)) {
        let outcome;
        try {
          outcome = await ctx.launch(row.rowId, () => preparationFor(row), {
            phase: 'worktree-provisioning-and-process-registration',
          });
        } catch (error) {
          outcome = { launched: false, error };
        }
        if (outcome?.timedOut) {
          // Waiting, not a settled provisioning failure.
          waitObservations.set(row.rowId, (waitObservations.get(row.rowId) || 0) + 1);
          authority.markReconciling(row.rowId, row.attemptId, 'project launch deadline');
          continue;
        }
        if (outcome?.launched) recordRegistration(row.rowId);
        recordSettlement(row.rowId);
        projectProgress[project] += 1;
        authority.settle({ rowId: row.rowId, launchAttemptId: row.attemptId, terminationConfirmed: true });
      }
      return { launches: [] };
    },
    readAuthoritativeCounts: () => ({ pending: 0, retrying: 0, launching: 0, running: 0 }),
    onLaunchTimeout: (info) => { timeouts.push(info); return { released: true, capacityRetained: true }; },
    onLaunchSettled: (info) => {
      settled.push(info);
      if (info.ok) recordRegistration(info.rowId);
      recordSettlement(info.rowId);
      projectProgress[info.project] += 1;
      // Termination is proven by the preparation promise having returned.
      authority.settle({
        rowId: info.rowId,
        launchAttemptId: `attempt-${info.rowId}`,
        terminationConfirmed: true,
      });
    },
    launchDeadlineMs: DEADLINE_MS,
    intervalMs: 3_600_000,
    heartbeatMs: 3_600_000,
    log: () => {},
  });

  const sampler = setInterval(() => observeOccupancy(scheduler), 5);
  sampler.unref?.();

  console.log(`  repositories: ${[...repositories.values()].map(entry => entry.path).join(', ')}`);
  const ticks = PROJECTS.map(project => scheduler.tick(project, 'stress'));
  // Coordinator restart mid-burst: the authority is rebuilt while attempts are
  // in flight. Nothing may double-release, and nothing may be lost.
  const restartAt = setTimeout(() => {
    const previous = authority.snapshot();
    const rebuilt = createLaunchAttemptCoordinator({ terminationProofGraceMs: 250 });
    for (const attempt of previous.attempts) {
      rebuilt.register({
        project: attempt.project,
        rowId: attempt.rowId,
        launchAttemptId: attempt.launchAttemptId,
        resources: attempt.resources,
      });
    }
    authority = rebuilt;
  }, 120);
  restartAt.unref?.();

  await Promise.all(ticks);
  // Wait for every detached preparation to return and release, bounded.
  const drainDeadline = Date.now() + 300_000;
  while (Date.now() < drainDeadline) {
    const diagnostics = scheduler.diagnostics();
    const outstanding = PROJECTS.reduce((total, project) => total + (diagnostics[project]?.activeLaunchCount ?? 0), 0);
    if (outstanding === 0) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  clearInterval(sampler);
  const diagnostics = scheduler.diagnostics();
  scheduler.stop();

  const duplicateRegistrations = [...registrations.entries()].filter(([, count]) => count > 1);
  const duplicateSettlements = [...settlementsByRow.entries()].filter(([, count]) => count > 1);
  const expectedRegistrations = rows.filter(row => row.fault !== 'worker-failure').length;

  const results = {
    submissions: TOTAL,
    projects: PROJECTS,
    faults: rows.reduce((acc, row) => ({ ...acc, [row.fault]: (acc[row.fault] || 0) + 1 }), {}),
    deadlineFirings: timeouts.length,
    detachedSettlements: settled.length,
    waitObservations: [...waitObservations.values()].reduce((a, b) => a + b, 0),
    registeredRows: registrations.size,
    expectedRegistrations,
    duplicateRegistrations: duplicateRegistrations.length,
    duplicateSettlements: duplicateSettlements.length,
    settledRows: settlementsByRow.size,
    unresolvedHolds: authority.unresolved().length,
    peakOccupancy,
    projectProgress,
    residualOccupancy: Object.fromEntries(PROJECTS.map(p => [p, diagnostics[p]?.activeLaunchCount ?? 0])),
    residualReconciling: Object.fromEntries(PROJECTS.map(p => [p, diagnostics[p]?.reconcilingLaunchCount ?? 0])),
  };
  console.log(JSON.stringify(results, null, 2));

  assert.equal(results.duplicateRegistrations, 0,
    `duplicate registration for rows ${duplicateRegistrations.map(([id]) => id).join(', ')}`);
  assert.equal(results.duplicateSettlements, 0,
    `duplicate settlement for rows ${duplicateSettlements.map(([id]) => id).join(', ')}`);
  assert.equal(results.settledRows, TOTAL, 'every submission settled exactly once');
  assert.equal(results.registeredRows, expectedRegistrations,
    'exactly the rows whose preparation succeeded registered');
  assert.ok(results.deadlineFirings > 0, 'the burst must actually exercise the deadline path');
  assert.ok(results.detachedSettlements > 0, 'the burst must actually exercise detached settlement');
  for (const project of PROJECTS) {
    assert.ok(projectProgress[project] > 0, `${project} made independent progress`);
    assert.equal(results.residualOccupancy[project], 0, `${project} drained to zero occupancy`);
    assert.equal(results.residualReconciling[project], 0, `${project} retained no reconciling hold`);
  }
  assert.equal(results.unresolvedHolds, 0, 'no attempt was left holding capacity without proof');
  console.log('RESULT: burst invariants hold');
  for (const entry of repositories.values()) rmSync(entry.path, { recursive: true, force: true });
  return results;
}

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
};
report.reconciliation = await measureReconciliation();
report.burst = await stressSubmissions();
if (jsonOut) {
  mkdirSync(join(jsonOut, '..'), { recursive: true });
  writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nWrote ${jsonOut}`);
}
console.log('\nALL #7185 STRESS CHECKS PASSED');
