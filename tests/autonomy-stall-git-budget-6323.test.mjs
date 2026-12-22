import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  AUTONOMY_PARTIAL_ROWS_PER_CYCLE,
  AUTONOMY_PROJECTS_PER_CYCLE,
  STALL_DETECTOR_CONDITIONS,
  createAutonomyStallDetector,
  createProjectInspectionPager,
} from '../src/autonomy-stall-detector.js';
import { runBootIoOperation, runWithBootIoContext } from '../src/boot-io-context.js';
import { BootReadinessGate } from '../src/boot-readiness-gate.js';

const NOW = Date.parse('2026-08-13T18:00:00.000Z');
const OLD = '2026-08-13T12:00:00.000Z';

function reachableCondition() {
  return STALL_DETECTOR_CONDITIONS.find(condition => condition.id === 'reachable-partial-on-default-branch');
}

function defaultBranchCondition() {
  return STALL_DETECTOR_CONDITIONS.find(condition => condition.id === 'default-branch-ahead');
}

test('#6323 64 projects advance and reconcile four scoped projects at a time', async () => {
  const projects = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [
    `project-${index}`,
    { path: `/fixture/project-${index}`, canonicalBranch: 'main' },
  ]));
  const pageSizes = [];
  const pager = createProjectInspectionPager({
    inspect: async page => {
      pageSizes.push(Object.keys(page).length);
      return Object.entries(page).map(([slug, project]) => ({
        slug,
        path: project.path,
        branch: 'main',
        currentBranch: 'main',
        upstream: 'origin/main',
        ahead: 0,
        dirtyPaths: [],
      }));
    },
  });

  const observed = [];
  for (let page = 0; page < 15; page += 1) {
    const result = await pager(projects);
    assert.equal(result.complete, false);
    assert.equal(result.states.length, AUTONOMY_PROJECTS_PER_CYCLE);
    observed.push(...result.states.map(state => state.slug));
  }
  const complete = await pager(projects);
  assert.equal(complete.complete, true);
  assert.equal(complete.states.length, AUTONOMY_PROJECTS_PER_CYCLE);
  observed.push(...complete.states.map(state => state.slug));
  assert.equal(new Set(observed).size, 64);
  assert.equal(Math.max(...pageSizes), AUTONOMY_PROJECTS_PER_CYCLE);
  assert.equal(pageSizes.length, 16);
});

test('#6323 500 reachable-partial candidates never exceed eight Git proofs per cycle', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT DEFAULT '',
      status TEXT NOT NULL,
      prompt_number TEXT,
      commit_verified_hash TEXT,
      error TEXT,
      stderr TEXT,
      terminal_reason TEXT,
      verdict_evidence TEXT,
      state_entered_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      created_at TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, content, status, prompt_number, commit_verified_hash,
      state_entered_at, updated_at, created_at
    ) VALUES (?, 'orbit', ?, 'partial', ?, ?, ?, ?, ?)
  `);
  db.exec('BEGIN');
  try {
    for (let id = 1; id <= 500; id += 1) {
      insert.run(
        id,
        `[Orbit] Prompt #${id} — partial fixture`,
        String(id),
        id.toString(16).padStart(40, '0'),
        OLD,
        OLD,
        OLD,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  let proofCalls = 0;
  let cycleProofCalls = 0;
  let maxCycleProofCalls = 0;
  const emitted = [];
  const detector = createAutonomyStallDetector({
    db,
    projects: { orbit: { path: '/fixture/orbit', canonicalBranch: 'main' } },
    thresholds: { reachablePartialMs: 0 },
    conditions: [reachableCondition()],
    inspectReachableCommit: async ({ row }) => {
      proofCalls += 1;
      cycleProofCalls += 1;
      if (Number(row.id) !== 1) return { ok: false, reason: 'not-reachable' };
      return {
        ok: true,
        commit: row.commit_verified_hash,
        canonicalTip: 'f'.repeat(40),
        canonicalRef: 'refs/heads/main',
        attribution: ['commit_verified_hash'],
      };
    },
    emit: event => emitted.push(event),
    now: () => NOW,
  });

  const cycle = async () => {
    cycleProofCalls = 0;
    const result = await detector.cycle();
    maxCycleProofCalls = Math.max(maxCycleProofCalls, cycleProofCalls);
    assert.deepEqual(result.errors, []);
    return result;
  };

  const first = await cycle();
  assert.equal(cycleProofCalls, AUTONOMY_PARTIAL_ROWS_PER_CYCLE);
  assert.equal(first.alarms.length, 1);
  assert.equal(first.alarms[0].metadata.queueRowId, 1);

  db.prepare("UPDATE prompts SET status = 'completed', updated_at = ? WHERE id = 1").run(OLD);
  const second = await cycle();
  assert.equal(cycleProofCalls, AUTONOMY_PARTIAL_ROWS_PER_CYCLE);
  assert.equal(second.clears.length, 1, 'a resolved active incident clears without an unbounded rescan');

  for (let index = 0; index < 70; index += 1) await cycle();
  assert.ok(proofCalls >= 499, 'the rotating cursor eventually observes the full historical set');
  assert.equal(maxCycleProofCalls, AUTONOMY_PARTIAL_ROWS_PER_CYCLE);
  assert.equal(emitted.filter(event => event.phase === 'alarm').length, 1);
  assert.equal(emitted.filter(event => event.phase === 'clear').length, 1);
  db.close();
});

test('#6323 a project page cannot false-clear an incident from an uninspected page', async () => {
  const db = new DatabaseSync(':memory:');
  const projects = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
    `project-${index}`,
    { path: `/fixture/project-${index}`, canonicalBranch: 'main' },
  ]));
  const pager = createProjectInspectionPager({
    inspect: async page => Object.entries(page).map(([slug, project]) => ({
      slug,
      path: project.path,
      branch: 'main',
      currentBranch: 'main',
      upstream: 'origin/main',
      ahead: 0,
      dirtyPaths: [],
    })),
  });
  const emitted = [];
  const detector = createAutonomyStallDetector({
    db,
    projects,
    conditions: [defaultBranchCondition()],
    thresholds: { defaultBranchAheadMs: 0 },
    inspectProjects: pager,
    emit: event => emitted.push(event),
    now: () => NOW,
  });
  db.prepare(`
    INSERT INTO autonomy_stall_incidents (
      condition_id, instance_key, project, entity, diagnosis, clear_diagnosis,
      metadata_json, first_seen_at, last_seen_at, alarmed_at
    ) VALUES (
      'default-branch-ahead', 'project-7:main:origin/main', 'project-7',
      'project-7 branch main', 'ahead', 'cleared', '{}', ?, ?, ?
    )
  `).run(OLD, OLD, OLD);

  const first = await detector.cycle();
  assert.equal(first.clears.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents WHERE cleared_at IS NULL').get().count, 1);
  const second = await detector.cycle();
  assert.equal(second.clears.length, 1);
  assert.equal(emitted.at(-1).project, 'project-7');
  db.close();
});

test('#6323 server admission waits for boot idle and pages fleet Git work', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /createProjectInspectionPager\(\{/);
  assert.match(server, /_bootReadinessGate\.whenIdle\(\)/);
  assert.match(server, /resolveAdmission\('idle-cap'\), 120_000/);
  assert.match(server, /maxRuntimeMs:\s*30_000/);
});

test('#6323 nested boot I/O uses one admission instead of self-deadlocking', async () => {
  let admissions = 0;
  const result = await runWithBootIoContext(
    async (_name, operation) => {
      admissions += 1;
      return operation();
    },
    () => runBootIoOperation('outer', () => (
      runBootIoOperation('inner', async () => 'done')
    )),
  );
  assert.equal(result, 'done');
  assert.equal(admissions, 1);
});

test('#6323 timed-out tasks remove queued boot I/O before it can run late', async () => {
  const gate = new BootReadinessGate({
    bootId: '6323-cancellation',
    taskConcurrency: 2,
    ioConcurrency: 1,
    taskTimeoutMs: 1_000,
  });
  gate.open('test');
  let releaseBlocker = null;
  const blocker = gate.request('blocker', ({ runOperation }) => runOperation(
    'active-blocker',
    () => new Promise(resolveBlocker => { releaseBlocker = resolveBlocker; }),
  ));
  while (!releaseBlocker) await new Promise(resolveImmediate => setImmediate(resolveImmediate));

  let queuedOperationRan = false;
  const victim = gate.request('victim', ({ runOperation }) => runOperation(
    'must-be-cancelled',
    async () => { queuedOperationRan = true; },
  ), { timeoutMs: 10 });
  await assert.rejects(victim, /aborted|timed out/i);
  assert.equal(queuedOperationRan, false);

  releaseBlocker('released');
  assert.equal(await blocker, 'released');
  assert.equal(await gate.request('after-timeout', ({ runOperation }) => runOperation('after', async () => 'ok')), 'ok');
  assert.equal(queuedOperationRan, false);
});
