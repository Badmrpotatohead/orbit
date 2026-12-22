import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import {
  getConvergenceAlertIdentity,
  listPendingHumanMergeAlerts,
  startSweepConvergence,
  surfacePendingHumanMergeAlert,
  waitForFixCompletion,
} from './sweep-convergence.js';
import { persistConvergenceResult } from './convergence-gate.js';
import { mountSweepConvergenceRoutes } from './routes/sweep-convergence.js';

function finding(id) {
  return {
    id,
    title: `Regression ${id}`,
    surface: 'home',
    selector: `#${id}`,
    rule: 'visual',
    dispatchEligible: true,
  };
}

function verdict(ids, target = 'demo') {
  const actionable = ids.map(finding);
  return {
    ok: true,
    target,
    overallVerdict: actionable.length ? 'fail' : 'pass',
    actionable,
    context: { quarantined: [], accepted: [], info: [], reachability: [], needsReferences: [] },
    warnings: [],
    envelopePath: `C:\\orbit\\sweep-reviews\\${target}-${ids.length}.json`,
  };
}

function baseConfig(mode = 'A') {
  return {
    projects: {
      app: {
        path: 'C:\\Projects\\App',
        settings: {
          sweepConvergence: { targets: { demo: { mode, maxIterations: 3 } } },
        },
      },
    },
  };
}

function makeStartDeps({ mode = 'A', reviewerVerdicts = [verdict(['a'])] } = {}) {
  const calls = {
    queueConvergenceIteration: [],
    approvePrompt: [],
    waitForFix: [],
    runBuild: [],
    runReviewerCheck: [],
    persistConvergenceResult: [],
    broadcast: [],
  };
  let sessionId = 10;
  let queueId = 100;
  let coordinatorId = 900;
  const deps = {
    config: baseConfig(mode),
    initQueue() {},
    ensureConvergenceSchema() {},
    getProject(slug) {
      if (slug === 'sweep') return { path: 'C:\\Sivants Projects\\Sweep' };
      if (slug === 'app') return { path: 'C:\\Projects\\App' };
      return null;
    },
    resolveReviewerTarget() {
      return {
        configured: true,
        sweepSlug: 'demo',
        projectPath: 'C:\\Projects\\App',
        sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
      };
    },
    async runReviewerCheck(args) {
      calls.runReviewerCheck.push(args);
      return reviewerVerdicts.shift();
    },
    async createSandboxSession(args) {
      return { ok: true, session: { id: ++sessionId, ...args } };
    },
    async queueConvergenceIteration(args) {
      calls.queueConvergenceIteration.push(args);
      const coord = args.coordinatorId || ++coordinatorId;
      return { coordinatorId: coord, subtaskId: queueId + 1000, queueId: ++queueId, phase: calls.queueConvergenceIteration.length };
    },
    async approvePrompt(id) {
      calls.approvePrompt.push(id);
      return { ok: true };
    },
    async waitForFix(args) {
      calls.waitForFix.push(args);
    },
    async runBuild(args) {
      calls.runBuild.push(args);
      return { ok: true };
    },
    async persistConvergenceResult(result) {
      calls.persistConvergenceResult.push(result);
      surfacePendingHumanMergeAlert({
        project: result.project,
        target: result.target,
        coordinator_id: result.coordinatorId ?? null,
        status: result.status,
        reason: result.reason,
        iterations: result.iterations,
        final_verdict_reference: result.finalVerdictReference,
        pendingHumanMerge: result.pendingHumanMerge,
      }, {
        broadcast: (event) => calls.broadcast.push(event),
      });
      return { id: calls.persistConvergenceResult.length };
    },
  };
  return { deps, calls };
}

test('startSweepConvergence Mode A queues pending approval with sandbox, linkage, audit metadata, and real guard paths', async () => {
  const { deps, calls } = makeStartDeps();
  let gateArgs = null;
  const result = await startSweepConvergence({
    projectSlug: 'app',
    deps: {
      ...deps,
      async runConvergenceGate(args) {
        gateArgs = args;
        return (await import('./convergence-gate.js')).runConvergenceGate(args);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(gateArgs.projectPath, 'C:\\Projects\\App');
  assert.equal(gateArgs.sweepRepoPath, 'C:\\Sivants Projects\\Sweep');
  assert.equal(calls.queueConvergenceIteration.length, 1);
  const queued = calls.queueConvergenceIteration[0];
  assert.equal(queued.status, 'pending_approval');
  assert.equal(queued.sandboxSessionId, 11);
  assert.equal(queued.metadata.source, 'sweep-convergence');
  assert.equal(queued.metadata.mode, 'A');
  assert.equal(queued.metadata.target, 'demo');
  assert.equal(calls.approvePrompt.length, 0);
});

test('Mode B queues, auto-approves, builds, re-reviews clean, persists pending human merge, and emits a dedicated alert', async () => {
  const { deps, calls } = makeStartDeps({ mode: 'B', reviewerVerdicts: [verdict(['a']), verdict([])] });
  const result = await startSweepConvergence({ projectSlug: 'app', deps });

  assert.equal(result.ok, true);
  assert.equal(result.result.status, 'clean');
  assert.equal(calls.queueConvergenceIteration.length, 1);
  assert.equal(calls.approvePrompt.length, 1);
  assert.equal(calls.waitForFix.length, 1);
  assert.equal(calls.runBuild.length, 1);
  assert.equal(calls.persistConvergenceResult[0].pendingHumanMerge, true);
  assert.equal(calls.broadcast[0].type, 'sweep-convergence-alert');
  assert.equal(calls.broadcast[0].action, 'upsert');
  assert.equal(calls.broadcast[0].alert.type, 'pending-human-merge');
});

test('convergence alert identity is deterministic, deduplicated, durable, and removed on resolution', () => {
  const row = {
    id: 7,
    project: 'app',
    target: 'demo',
    coordinator_id: 42,
    status: 'bound_hit',
    reason: 'iteration_limit',
    iterations: 3,
    final_verdict_reference: 'review/demo/final.json',
    pending_human_merge: 1,
    pendingHumanMerge: true,
    details: null,
  };
  const identity = getConvergenceAlertIdentity(row);
  assert.equal(getConvergenceAlertIdentity({ ...row }), identity);

  const db = {
    exec() {},
    prepare(sql) {
      assert.match(sql, /pending_human_merge = 1/);
      return { all: () => [row, { ...row }] };
    },
  };
  const firstBoot = listPendingHumanMergeAlerts(db);
  const restarted = listPendingHumanMergeAlerts(db);
  assert.equal(firstBoot.length, 1);
  assert.equal(restarted.length, 1);
  assert.equal(firstBoot[0].id, identity);
  assert.equal(restarted[0].id, identity);

  const events = [];
  surfacePendingHumanMergeAlert(row, { broadcast: event => events.push(event) });
  surfacePendingHumanMergeAlert({ ...row, pendingHumanMerge: false, pending_human_merge: 0 }, {
    broadcast: event => events.push(event),
  });
  assert.deepEqual(events.map(event => event.action), ['upsert', 'remove']);
  assert.equal(events[0].alert.id, events[1].alert.id);
});

function makeConvergenceDb() {
  const rows = [];
  let nextId = 1;
  return {
    exec() {},
    transaction(fn) { return fn; },
    prepare(sql) {
      if (/SET pending_human_merge = 0[\s\S]*coordinator_id IS NOT/.test(sql)) {
        return {
          run(project, target, coordinatorId) {
            let changes = 0;
            for (const row of rows) {
              if (row.project === project && row.target === target
                  && row.pending_human_merge === 1 && row.coordinator_id !== coordinatorId) {
                row.pending_human_merge = 0;
                changes++;
              }
            }
            return { changes };
          },
        };
      }
      if (/SELECT id FROM convergence_results/.test(sql)) {
        return {
          get(project, target, coordinatorId) {
            return rows.find(row => row.project === project
              && row.target === target && row.coordinator_id === coordinatorId) || null;
          },
        };
      }
      if (/UPDATE convergence_results[\s\S]*SET status =/.test(sql)) {
        return {
          run(status, reason, iterations, finalReference, pending, details, id) {
            const row = rows.find(candidate => candidate.id === id);
            Object.assign(row, {
              status,
              reason,
              iterations,
              final_verdict_reference: finalReference,
              pending_human_merge: pending,
              details,
            });
            return { changes: 1 };
          },
        };
      }
      if (/INSERT INTO convergence_results/.test(sql)) {
        return {
          run(project, target, coordinatorId, status, reason, iterations, finalReference, pending, details) {
            const id = nextId++;
            rows.push({
              id,
              project,
              target,
              coordinator_id: coordinatorId,
              status,
              reason,
              iterations,
              final_verdict_reference: finalReference,
              pending_human_merge: pending,
              details,
              updated_at: id,
            });
            return { lastInsertRowid: id };
          },
        };
      }
      if (/WHERE pending_human_merge = 1/.test(sql)) {
        return { all: () => rows.filter(row => row.pending_human_merge === 1).toReversed() };
      }
      throw new Error(`Unexpected convergence SQL: ${sql}`);
    },
  };
}

test('new convergence results supersede older alerts and resolving the latest row clears it durably', () => {
  const db = makeConvergenceDb();
  persistConvergenceResult({
    project: 'app',
    target: 'demo',
    coordinatorId: 41,
    status: 'bound_hit',
    finalVerdictReference: 'review/41.json',
    pendingHumanMerge: true,
    db,
  });
  persistConvergenceResult({
    project: 'app',
    target: 'demo',
    coordinatorId: 42,
    status: 'clean',
    finalVerdictReference: 'review/42.json',
    pendingHumanMerge: true,
    db,
  });
  let alerts = listPendingHumanMergeAlerts(db);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].coordinatorId, 42);

  persistConvergenceResult({
    project: 'app',
    target: 'demo',
    coordinatorId: 42,
    status: 'clean',
    finalVerdictReference: 'review/42.json',
    pendingHumanMerge: false,
    db,
  });
  alerts = listPendingHumanMergeAlerts(db);
  assert.deepEqual(alerts, []);
});

test('waitForFixCompletion times out instead of hanging or tight polling', async () => {
  let reads = 0;
  const sleeps = [];
  await assert.rejects(
    waitForFixCompletion({
      queueId: 42,
      timeoutMs: 100,
      initialDelayMs: 10,
      maxDelayMs: 30,
      now: () => reads++ * 40,
      sleep: async (ms) => { sleeps.push(ms); },
      getQueueEntry: () => ({ id: 42, status: 'running' }),
    }),
    /timed out/,
  );
  assert.deepEqual(sleeps, [50, 50]);
});

test('route module kicks convergence flow and returns persisted result', async () => {
  const app = express();
  app.use(express.json());
  const starts = [];
  mountSweepConvergenceRoutes({
    app,
    requireLocalhost: (_req, _res, next) => next(),
    config: baseConfig(),
    start: async (args) => { starts.push(args); return { ok: true, flowId: 1 }; },
    getResult: () => ({ project: 'app', target: 'demo', status: 'clean', pendingHumanMerge: true }),
    getAlerts: () => [{
      id: 'sweep-convergence-alert-stable',
      type: 'pending-human-merge',
      project: 'app',
      target: 'demo',
    }],
  });
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const runRes = await fetch(`http://127.0.0.1:${port}/api/sweep-convergence/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'app', target: 'demo' }),
    });
    assert.equal(runRes.status, 202);
    const runJson = await runRes.json();
    assert.equal(runJson.ok, true);

    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts[0].projectSlug, 'app');
    assert.equal(starts[0].targetSlug, 'demo');

    const resultRes = await fetch(`http://127.0.0.1:${port}/api/sweep-convergence/result?project=app&target=demo`);
    assert.equal(resultRes.status, 200);
    assert.equal((await resultRes.json()).result.status, 'clean');

    const alertsRes = await fetch(`http://127.0.0.1:${port}/api/sweep-convergence/alerts`);
    assert.equal(alertsRes.status, 200);
    assert.equal((await alertsRes.json()).alerts[0].id, 'sweep-convergence-alert-stable');
    const restartRes = await fetch(`http://127.0.0.1:${port}/api/sweep-convergence/alerts`);
    assert.equal((await restartRes.json()).alerts.length, 1);

    const badRes = await fetch(`http://127.0.0.1:${port}/api/sweep-convergence/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'missing' }),
    });
    assert.equal(badRes.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
