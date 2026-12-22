import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  DEFAULT_STALL_THRESHOLDS,
  STALL_DETECTOR_CONDITIONS,
  createAutonomyStallDetector,
} from '../src/autonomy-stall-detector.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

const BASE_NOW = Date.parse('2026-08-08T16:00:00.000Z');
const OLD = '2026-08-08T14:00:00.000Z';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT DEFAULT '',
      status TEXT NOT NULL,
      prompt_number TEXT,
      depends_on TEXT,
      pre_approved INTEGER DEFAULT 0,
      launch_state TEXT,
      terminal_reason TEXT,
      state_entered_at TEXT,
      finalizing_started_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT
    );
    CREATE TABLE prompt_state_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER,
      project TEXT,
      transitioned_at TEXT
    );
    CREATE TABLE worktree_dependency_pool (
      slug TEXT,
      slot_id INTEGER,
      state TEXT,
      owner_queue_row_id INTEGER,
      owner_pid INTEGER,
      owner_process_started_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER,
      project TEXT,
      state TEXT,
      worker_pid INTEGER,
      worker_process_started_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      completed_at TEXT
    );
  `);
  return db;
}

function condition(id) {
  const found = STALL_DETECTOR_CONDITIONS.find(entry => entry.id === id);
  assert.ok(found, `condition ${id} must be registered`);
  return found;
}

async function exerciseCondition({
  conditionId,
  arrange,
  clear,
  alarmPattern,
  clearPattern,
  inspectProjects = async () => [],
  verifyOwner = async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
}) {
  const db = fixture();
  const events = [];
  try {
    await arrange(db);
    const selected = condition(conditionId);
    const detector = createAutonomyStallDetector({
      db,
      projects: { orbit: { path: '/fixture/orbit', settings: { maxParallelSessions: 3 } } },
      settings: { maxParallelSessions: 3 },
      thresholds: { [selected.thresholdKey]: 0 },
      conditions: [selected],
      emit: event => events.push(event),
      inspectProjects,
      verifyOwner,
      now: () => BASE_NOW,
    });

    for (let cycle = 0; cycle < 3; cycle += 1) {
      const result = await detector.cycle();
      assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    }
    assert.equal(events.filter(event => event.phase === 'alarm').length, 1, 'three unresolved cycles emit exactly one alarm');
    assert.match(events[0].diagnosis, alarmPattern);
    assert.match(events[0].diagnosis, /Inspect|Correct|Identify/i, 'diagnosis includes a suggested operator action');
    assert.match(events[0].diagnosis, /AU1 made no repair/, 'alarm is explicitly observe-only');

    const restartedDetector = createAutonomyStallDetector({
      db,
      projects: { orbit: { path: '/fixture/orbit', settings: { maxParallelSessions: 3 } } },
      settings: { maxParallelSessions: 3 },
      thresholds: { [selected.thresholdKey]: 0 },
      conditions: [selected],
      emit: event => events.push(event),
      inspectProjects,
      verifyOwner,
      now: () => BASE_NOW,
    });
    await restartedDetector.cycle();
    assert.equal(events.length, 1, 'persisted incident state dedupes after detector restart');

    await clear(db);
    await restartedDetector.cycle();
    const clearEvents = events.filter(event => event.phase === 'clear');
    assert.equal(clearEvents.length, 1, 'clearing the condition emits exactly one clear notice');
    assert.match(clearEvents[0].diagnosis, clearPattern);
    await detector.cycle();
    assert.equal(events.length, 2, 'the cleared state does not repeat either notice');

    const incident = db.prepare('SELECT * FROM autonomy_stall_incidents WHERE condition_id = ?').get(conditionId);
    assert.ok(incident.alarmed_at, 'alarm is persisted');
    assert.ok(incident.cleared_at, 'clear is persisted');
  } finally {
    db.close();
  }
}

test('queue idle with three available slots names the blocked row and clears', async () => {
  await exerciseCondition({
    conditionId: 'queue-idle-with-capacity',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (101, 'orbit', 'pending', '6115', ?, ?)`).run(OLD, OLD);
      db.prepare(`INSERT INTO prompt_state_transitions (queue_row_id, project, transitioned_at)
        VALUES (101, 'orbit', ?)`).run(OLD);
    },
    clear(db) { db.prepare("UPDATE prompts SET status = 'running' WHERE id = 101").run(); },
    alarmPattern: /q101 \(Prompt #6115\).*3\/3 project dispatch slots are available/i,
    clearPattern: /Cleared: q101 \(Prompt #6115\)/,
  });
});

test('waiting row on a nonexistent dependency names both row and dependency and clears', async () => {
  await exerciseCondition({
    conditionId: 'waiting-on-terminal-dependency',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, depends_on, created_at, updated_at)
        VALUES (102, 'orbit', 'waiting', '6116', 'orbit#9999', ?, ?)`).run(OLD, OLD);
    },
    clear(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (9999, 'orbit', 'running', '9999', ?, ?)`).run(OLD, OLD);
    },
    alarmPattern: /q102 \(Prompt #6116\).*nonexistent dependency orbit Prompt #9999/i,
    clearPattern: /q102 \(Prompt #6116\).*orbit Prompt #9999/i,
  });
});

test('terminal queue row owning a dependency-pool slot names row and slot and clears', async () => {
  await exerciseCondition({
    conditionId: 'terminal-row-owns-pool-slot',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (103, 'orbit', 'cancelled', '6117', ?, ?)`).run(OLD, OLD);
      db.prepare(`INSERT INTO worktree_dependency_pool
        (slug, slot_id, state, owner_queue_row_id, created_at, updated_at)
        VALUES ('orbit', 2, 'owned', 103, ?, ?)`).run(OLD, OLD);
    },
    clear(db) { db.prepare("UPDATE worktree_dependency_pool SET state = 'available', owner_queue_row_id = NULL WHERE slot_id = 2").run(); },
    alarmPattern: /dependency-pool slot 2 is owned by q103 \(Prompt #6117\).*terminal \(cancelled\)/i,
    clearPattern: /dependency-pool slot 2.*q103 \(Prompt #6117\)/i,
  });
});

test('dead-owner integration transaction names transaction and queue row and clears', async () => {
  await exerciseCondition({
    conditionId: 'blocked-integration-transaction',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (104, 'orbit', 'finalizing', '6118', ?, ?)`).run(OLD, OLD);
      db.prepare(`INSERT INTO run_integration_transactions
        (id, queue_row_id, project, state, worker_pid, worker_process_started_at, created_at, updated_at)
        VALUES (44, 104, 'orbit', 'applying', 424242, '424242:10', ?, ?)`).run(OLD, OLD);
    },
    clear(db) { db.prepare("UPDATE run_integration_transactions SET state = 'complete', completed_at = ? WHERE id = 44").run(OLD); },
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    alarmPattern: /Integration transaction 44 for q104 \(Prompt #6118\).*PID 424242 is dead/i,
    clearPattern: /integration transaction 44 for q104 \(Prompt #6118\)/i,
  });
});

test('ahead default branch names branch and upstream and clears', async () => {
  let ahead = 2;
  await exerciseCondition({
    conditionId: 'default-branch-ahead',
    arrange() {},
    clear() { ahead = 0; },
    inspectProjects: async () => [{
      slug: 'orbit', path: '/fixture/orbit', branch: 'main', currentBranch: 'main', upstream: 'origin/main', ahead, dirtyPaths: [],
    }],
    alarmPattern: /orbit local default branch main is 2 commits ahead of origin\/main/i,
    clearPattern: /orbit local default branch main is no longer ahead of origin\/main/i,
  });
});

test('dirty canonical checkout names branch and changed path and clears', async () => {
  let dirtyPaths = ['src/server.js'];
  await exerciseCondition({
    conditionId: 'canonical-worktree-dirty',
    arrange() {},
    clear() { dirtyPaths = []; },
    inspectProjects: async () => [{
      slug: 'orbit', path: '/fixture/orbit', branch: 'main', currentBranch: 'main', upstream: 'origin/main', ahead: 0, dirtyPaths,
    }],
    alarmPattern: /orbit canonical checkout on main is dirty.*src\/server\.js/i,
    clearPattern: /orbit canonical checkout on main is clean again/i,
  });
});

test('suppressed open incident is updated instead of reinserted', async () => {
  const db = fixture();
  const dirtyPaths = ['src/server.js'];
  try {
    const detector = createAutonomyStallDetector({
      db,
      projects: { orbit: { path: '/fixture/orbit' } },
      thresholds: { canonicalWorktreeDirtyMs: 0 },
      conditions: [condition('canonical-worktree-dirty')],
      inspectProjects: async () => [{
        slug: 'orbit', path: '/fixture/orbit', branch: 'main', currentBranch: 'main',
        upstream: 'origin/main', ahead: 0, dirtyPaths,
      }],
      now: () => BASE_NOW,
    });

    const first = await detector.cycle();
    assert.deepEqual(first.errors, []);
    db.prepare(`UPDATE autonomy_stall_incidents
      SET suppressed_at = ?, suppressed_by = ?, suppression_reason = ?
      WHERE condition_id = 'canonical-worktree-dirty'`).run(OLD, 'test', 'dismissed');

    const second = await detector.cycle();
    assert.deepEqual(second.errors, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents').get().count, 1);
    const incident = db.prepare(`SELECT * FROM autonomy_stall_incidents
      WHERE condition_id = 'canonical-worktree-dirty'`).get();
    assert.equal(incident.suppressed_by, 'test');
    assert.equal(incident.last_seen_at, new Date(BASE_NOW).toISOString());
  } finally {
    db.close();
  }
});

test('verification_unreported row names the queue row and clears', async () => {
  await exerciseCondition({
    conditionId: 'verification-unreported',
    arrange(db) {
      const reason = JSON.stringify({ evidence: { verificationState: 'verification_unreported' } });
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, terminal_reason, created_at, updated_at)
        VALUES (105, 'orbit', 'completed', '6119', ?, ?, ?)`).run(reason, OLD, OLD);
    },
    clear(db) { db.prepare("UPDATE prompts SET terminal_reason = '{}' WHERE id = 105").run(); },
    alarmPattern: /q105 \(Prompt #6119\).*verification_unreported/i,
    clearPattern: /q105 \(Prompt #6119\).*no longer has verification_unreported/i,
  });
});

test('evidence_incomplete row names the queue row and clears', async () => {
  await exerciseCondition({
    conditionId: 'evidence-incomplete',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (106, 'orbit', 'evidence_incomplete', '6120', ?, ?)`).run(OLD, OLD);
    },
    clear(db) { db.prepare("UPDATE prompts SET status = 'completed' WHERE id = 106").run(); },
    alarmPattern: /q106 \(Prompt #6120\).*evidence_incomplete/i,
    clearPattern: /q106 \(Prompt #6120\).*no longer evidence_incomplete/i,
  });
});

test('finalizing_blocked row names the queue row and clears', async () => {
  await exerciseCondition({
    conditionId: 'finalizing-blocked',
    arrange(db) {
      db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, created_at, updated_at)
        VALUES (107, 'orbit', 'finalizing_blocked', '6121', ?, ?)`).run(OLD, OLD);
    },
    clear(db) { db.prepare("UPDATE prompts SET status = 'finalizing' WHERE id = 107").run(); },
    alarmPattern: /q107 \(Prompt #6121\).*finalizing_blocked/i,
    clearPattern: /q107 \(Prompt #6121\).*no longer finalizing_blocked/i,
  });
});

test('queue-idle threshold stays comfortably above normal 4-5 minute finalization latency', () => {
  assert.ok(DEFAULT_STALL_THRESHOLDS.queueIdleMs >= 10 * 60_000);
  assert.ok(DEFAULT_STALL_THRESHOLDS.queueIdleMs > 5 * 60_000);
  assert.equal(new Set(STALL_DETECTOR_CONDITIONS.map(entry => entry.thresholdKey)).size, STALL_DETECTOR_CONDITIONS.length);
});

test('detector leaves queue and pool repair writes to their owners and delegates checkout sync', () => {
  const source = readFileSync(resolve('src/autonomy-stall-detector.js'), 'utf8');
  assert.doesNotMatch(source, /UPDATE\s+(?:prompts|worktree_dependency_pool|run_integration_transactions)\b/i);
  assert.match(source, /await context\.syncCanonicalCheckout\(\{/);
  assert.match(source, /UPDATE autonomy_stall_incidents/, 'only incident lifecycle persistence is expected');
});

test('normal idle period produces zero false alarms', async () => {
  const db = fixture();
  const emitted = [];
  let currentNow = BASE_NOW;
  try {
    const detector = createAutonomyStallDetector({
      db,
      projects: { orbit: { path: '/fixture/orbit' } },
      inspectProjects: async () => [{
        slug: 'orbit', path: '/fixture/orbit', branch: 'main', currentBranch: 'main', upstream: 'origin/main', ahead: 0, dirtyPaths: [],
      }],
      emit: event => emitted.push(event),
      now: () => currentNow,
    });
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const result = await detector.cycle();
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.alarms, []);
      assert.deepEqual(result.clears, []);
      currentNow += 60_000;
    }
    assert.deepEqual(emitted, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents').get().count, 0);
  } finally {
    db.close();
  }
});

test('desktop notification route refreshes Needs You and exposes no repair control', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const start = dashboard.indexOf('function handleAutonomyStallEvent(evt)');
  const end = dashboard.indexOf('\nasync function approveWatchdog', start);
  assert.ok(start >= 0 && end > start);
  const handler = dashboard.slice(start, end);
  assert.match(handler, /needsYouRefresh\(\{ forceSummary: true \}\)/);
  assert.doesNotMatch(handler, /fetch\(|repair|recover|restart/i);
  assert.match(dashboard, /_sseRouter\.on\('autonomy-stall-alarm'/);
  assert.match(dashboard, /_sseRouter\.on\('autonomy-stall-clear'/);
});

test('server arms the detector after dashboard readiness with the existing typed event broadcaster', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /createAutonomyStallDetector\(\{/);
  assert.match(server, /emit:\s*broadcastDeployEvent/);
  assert.match(server, /_dashboardReadyPromise\.then\(async \(\) => \{/);
  assert.match(server, /_bootReadinessGate\.whenIdle\(\)/);
  assert.match(server, /periodic detector started after startup idle admission=/);
  assert.match(server, /_ioGovernor\.run\(\s*'autonomy-stall-project-scan'/);
});
