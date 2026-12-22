import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  CompletionProjectionDeltaController,
  ensureCompletionProjectionIncrementalSchema,
} from '../src/completion-projection-incremental.js';
import { createCompletionProjectionDeltaRuntime } from '../src/completion-projection-delta-runtime.js';

function createController(overrides = {}) {
  return new CompletionProjectionDeltaController({
    coalesceDelayMs: 10,
    derive: async batch => ({
      rows: batch.rowIds.map(rowId => ({ rowId, inputHash: `${batch.project}:${rowId}`, output: rowId })),
    }),
    currentInputHash: async (rowId, project) => `${project}:${rowId}`,
    apply: async () => {},
    ...overrides,
  });
}

function compact(batch) {
  return {
    project: batch.project,
    rowIds: [...batch.rowIds],
    commitHashes: [...batch.commitHashes],
  };
}

test('two projects invalidated before drain produce separate FIFO batches', async () => {
  const batches = [];
  const controller = createController({
    derive: async batch => {
      batches.push(compact(batch));
      return { rows: [] };
    },
  });

  controller.invalidate({ project: 'alpha', rowIds: [11], commitHashes: ['aaaaaaaa'], reason: 'alpha-change' });
  controller.invalidate({ project: 'beta', rowIds: [22], commitHashes: ['bbbbbbbb'], reason: 'beta-change' });
  assert.deepEqual(controller.diagnostics().pendingProjects, ['alpha', 'beta']);
  await controller.whenIdle();

  assert.deepEqual(batches, [
    { project: 'alpha', rowIds: [11], commitHashes: ['aaaaaaaa'] },
    { project: 'beta', rowIds: [22], commitHashes: ['bbbbbbbb'] },
  ]);
});

test('a second project arriving while the first is active remains isolated', async () => {
  const batches = [];
  let firstStarted;
  let releaseFirst;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const controller = createController({
    coalesceDelayMs: 0,
    derive: async batch => {
      batches.push(compact(batch));
      if (batch.project === 'alpha') {
        firstStarted();
        await gate;
      }
      return { rows: [] };
    },
  });

  controller.invalidate({ project: 'alpha', rowIds: [1], commitHashes: ['aaaaaaa1'] });
  await started;
  controller.invalidate({ project: 'beta', rowIds: [2], commitHashes: ['bbbbbbb2'] });
  assert.deepEqual(controller.diagnostics().pendingProjects, ['beta']);
  releaseFirst();
  await controller.whenIdle();

  assert.deepEqual(batches, [
    { project: 'alpha', rowIds: [1], commitHashes: ['aaaaaaa1'] },
    { project: 'beta', rowIds: [2], commitHashes: ['bbbbbbb2'] },
  ]);
});

test('a failed batch restores behind another project without contaminating it', async () => {
  const batches = [];
  const applied = [];
  let alphaAttempts = 0;
  let firstStarted;
  let releaseFailure;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const failureGate = new Promise(resolve => { releaseFailure = resolve; });
  const controller = createController({
    coalesceDelayMs: 0,
    retryDelayMs: 0,
    derive: async batch => {
      batches.push(compact(batch));
      if (batch.project === 'alpha' && ++alphaAttempts === 1) {
        firstStarted();
        await failureGate;
        throw new Error('synthetic alpha failure');
      }
      return {
        rows: batch.rowIds.map(rowId => ({ rowId, inputHash: `${batch.project}:${rowId}`, output: rowId })),
      };
    },
    apply: async (rows, { batch }) => applied.push({ project: batch.project, rowIds: rows.map(row => row.rowId) }),
  });

  controller.invalidate({ project: 'alpha', rowIds: [10] });
  await started;
  controller.invalidate({ project: 'beta', rowIds: [20] });
  releaseFailure();
  await controller.whenIdle();

  assert.deepEqual(batches.map(compact), [
    { project: 'alpha', rowIds: [10], commitHashes: [] },
    { project: 'beta', rowIds: [20], commitHashes: [] },
    { project: 'alpha', rowIds: [10], commitHashes: [] },
  ]);
  assert.deepEqual(applied, [
    { project: 'beta', rowIds: [20] },
    { project: 'alpha', rowIds: [10] },
  ]);
  assert.equal(controller.telemetry[0].project, 'alpha');
  assert.match(controller.telemetry[0].error, /synthetic alpha failure/);
});

test('a project in long backoff yields to healthy work without losing its failure streak', async t => {
  const batches = [];
  const passes = [];
  let resolveAlphaPass;
  let resolveBetaPass;
  const alphaPass = new Promise(resolve => { resolveAlphaPass = resolve; });
  const betaPass = new Promise(resolve => { resolveBetaPass = resolve; });
  const controller = createController({
    coalesceDelayMs: 0,
    retryDelayMs: 60_000,
    maxRetryDelayMs: 60_000,
    derive: async batch => {
      batches.push(compact(batch));
      if (batch.project === 'alpha') throw new Error('alpha remains unavailable');
      return { rows: [] };
    },
    onPass: pass => {
      passes.push({ project: pass.project, applied: pass.applied, error: pass.error || null });
      if (pass.project === 'alpha') resolveAlphaPass();
      if (pass.project === 'beta') resolveBetaPass();
    },
  });
  t.after(() => controller.stop());

  controller.invalidate({ project: 'alpha', rowIds: [101] });
  await alphaPass;
  await new Promise(resolve => setImmediate(resolve));
  const alphaKey = controller._retryProjectKey('alpha');
  assert.equal(controller.failureCountByProject.get(alphaKey), 1);
  assert.ok(controller.retryNotBeforeByProject.has(alphaKey), 'alpha owns an unresolved retry deadline');

  controller.invalidate({ project: 'beta', rowIds: [202] });
  await betaPass;
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(batches, [
    { project: 'alpha', rowIds: [101], commitHashes: [] },
    { project: 'beta', rowIds: [202], commitHashes: [] },
  ]);
  assert.deepEqual(passes.map(pass => pass.project), ['alpha', 'beta']);
  assert.equal(controller.failureCountByProject.get(alphaKey), 1,
    'beta success must not reset alpha failure history');
  assert.equal(controller.failureCount, 1, 'public compatibility count reflects the unresolved alpha streak');
  assert.ok(controller.retryNotBeforeByProject.has(alphaKey), 'beta must not consume alpha retry eligibility');
});

test('background admission observes only one project bucket at a time', async () => {
  const admissions = [];
  const controller = createController({
    admit: pending => {
      admissions.push({
        project: pending.project,
        rowIds: [...pending.rowIds],
        commitHashes: [...pending.commitHashes],
      });
      return { run: true };
    },
    derive: async () => ({ rows: [] }),
  });

  controller.invalidate({ project: 'alpha', rowIds: [3], commitHashes: ['aaaaaaa3'] });
  controller.invalidate({ project: 'beta', rowIds: [4], commitHashes: ['bbbbbbb4'] });
  await controller.whenIdle();

  assert.deepEqual(admissions, [
    { project: 'alpha', rowIds: [3], commitHashes: ['aaaaaaa3'] },
    { project: 'beta', rowIds: [4], commitHashes: ['bbbbbbb4'] },
  ]);
});

test('descriptor merge contains a hard cross-project mismatch tripwire', () => {
  const source = readFileSync(new URL('../src/completion-projection-incremental.js', import.meta.url), 'utf8');
  assert.match(source, /target\.project && incomingProject && target\.project !== incomingProject/);
  assert.match(source, /completion projection descriptor project mismatch/);
});

test('runtime crash recovery keeps journaled projects in separate pending buckets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-projection-isolation-'));
  const dbPath = join(root, 'queue.db');
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath);
  let runtime = null;
  t.after(async () => {
    await runtime?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  ensureCompletionProjectionIncrementalSchema(db);
  const insertState = db.prepare(`
    INSERT INTO completion_projection_state
      (project,active_generation,audit_epoch,algorithm_version,maintenance_required,pending_generation)
    VALUES (?,0,0,?,0,1)
  `);
  const insertPending = db.prepare(`
    INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
    VALUES (?,'row',?,1,'crash-recovery-fixture')
  `);
  for (const [project, rowId] of [['alpha', '31'], ['beta', '42']]) {
    insertState.run(project, COMPLETION_PROJECTION_ALGORITHM_VERSION);
    insertPending.run(project, rowId);
  }

  runtime = createCompletionProjectionDeltaRuntime({
    dbPath,
    getDb: () => db,
    getProject: project => ({ slug: project, path: root }),
    cachePathForProject: project => join(root, `${project}.json`),
    admitBackgroundWork: () => ({ run: false, retryAfterMs: 60_000, reason: 'test-hold' }),
    log: () => {},
  });

  const diagnostics = runtime.diagnostics();
  assert.equal(diagnostics.pendingCount, 2);
  assert.equal(diagnostics.pendingProjectCount, 2);
  assert.deepEqual(diagnostics.pendingProjects, ['alpha', 'beta']);
});
