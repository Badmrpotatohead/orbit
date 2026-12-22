import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  attachProcessIdentity,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
  terminateVerifiedOrbitProcess,
} from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { ensureRuntimeReviewSchema, requestRuntimeReview } from '../src/runtime-review.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const fakePtyEntry = join(process.cwd(), 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
mkdirSync(scratchRoot, { recursive: true });

function grantFor(pid, overrides = {}) {
  const deadline = new Date(Date.now() + 60_000).toISOString();
  return {
    queueRowId: 6867,
    project: 'orbit-fixture',
    runToken: 'run-token-6867',
    intentToken: 'intent-token-6867',
    launchAttemptId: 'attempt-6867',
    sessionId: 'session-6867',
    runnerType: 'codex',
    pid,
    processStartIdentity: '',
    serverInstanceId: 'server-6867',
    leaseDeadline: deadline,
    maxAttemptDeadline: deadline,
    ...overrides,
  };
}

test('handle-proof grant still authorizes broker termination after the ownership row is stamped', { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(scratchRoot, 'termination-grant-6867-'));
  const broker = createAgentPtyBroker({
    controlDbPath: join(root, 'queue.db'),
    controlTimeoutMs: 1_000,
  });
  let child;
  let launchGrant;
  try {
    child = await broker.spawn({
      nodePtyEntry: fakePtyEntry,
      command: 'termination-grant-6867',
      args: [],
      cwd: process.cwd(),
      env: { ...process.env },
      cols: 80,
      rows: 24,
    });
    launchGrant = grantFor(child.pid);
    assert.equal((await child.installTerminationGrant(launchGrant)).accepted, true);

    const stampedOwnership = {
      ...launchGrant,
      processStartIdentity: `lazy-stamp-${child.pid}`,
    };
    const terminated = await child.terminateVerified(
      stampedOwnership,
      'SIGTERM',
      'handle-proof-lazy-stamp-regression',
    );
    assert.equal(terminated.accepted, true);
  } finally {
    if (child && launchGrant) {
      await child.terminateVerified(launchGrant, 'SIGTERM', 'fixture-cleanup').catch(() => {});
    }
    await broker.shutdownAndWait();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('POSIX escalation signals the verified wrapper process group', async () => {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  const pid = 68_670;
  const ownership = grantFor(pid, { processStartIdentity: 'start-68670' });
  const intent = establishLaunchIntent(db, ownership);
  assert.equal(intent.ok, true);
  assert.equal(attachProcessIdentity(db, {
    queueRowId: ownership.queueRowId,
    intentToken: intent.intentToken,
    pid,
    processStartIdentity: ownership.processStartIdentity,
    registrationEvidence: { test: true },
  }).ok, true);

  const calls = [];
  const result = await terminateVerifiedOrbitProcess(db, {
    queueRowId: ownership.queueRowId,
    pid,
    reason: 'posix-process-group-regression',
    policy: 'test',
    platform: 'linux',
    killImpl: async (targetPid, signal) => {
      calls.push({ pid: targetPid, signal });
      return true;
    },
    forceKillImpl: async (targetPid) => {
      calls.push({ pid: targetPid, signal: 'WINDOWS_FORCE_PATH' });
      return true;
    },
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    graceMs: 0,
    log: () => {},
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { pid, signal: 'SIGTERM' },
    { pid: -pid, signal: 'SIGKILL' },
  ]);
  db.close();
});

function createRuntimeReviewSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      prompt_number TEXT,
      metadata TEXT,
      started_at TEXT,
      created_at TEXT,
      last_stream_activity_at TEXT
    );
    CREATE TABLE prompt_content_revisions (
      queue_row_id INTEGER NOT NULL,
      revision INTEGER NOT NULL
    );
    CREATE TABLE runner_process_ownership (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT,
      run_token TEXT,
      intent_token TEXT,
      launch_attempt_id TEXT,
      session_id TEXT,
      runner_type TEXT,
      pid INTEGER,
      process_start_identity TEXT,
      server_instance_id TEXT,
      lease_deadline TEXT,
      max_attempt_deadline TEXT,
      configured_budget_ms INTEGER,
      cumulative_consumed_ms INTEGER,
      active_interval_started_at TEXT,
      ownership_state TEXT,
      updated_at TEXT
    );
  `);
  ensureRuntimeReviewSchema(db);
}

test('runtime review persists after a handle-proof grant is lazily stamped in the ownership row', () => {
  const db = new DatabaseSync(':memory:');
  createRuntimeReviewSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const startedAt = new Date(now - 60_000).toISOString();
  const stampedOwnership = grantFor(68_671, {
    processStartIdentity: 'lazy-stamp-68671',
    leaseDeadline: new Date(now).toISOString(),
    maxAttemptDeadline: new Date(now).toISOString(),
  });
  db.prepare(`INSERT INTO prompts VALUES (?, ?, ?, 'running', '#6867', '{}', ?, ?, ?)`)
    .run(
      stampedOwnership.queueRowId,
      stampedOwnership.project,
      '[Orbit] Prompt #6867 — Make the broker termination grant satisfiable on POSIX',
      startedAt,
      startedAt,
      startedAt,
    );
  db.prepare(`INSERT INTO prompt_content_revisions VALUES (?, 1)`)
    .run(stampedOwnership.queueRowId);
  db.prepare(`
    INSERT INTO runner_process_ownership VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 60000, 0, ?, 'verified', ?
    )
  `).run(
    stampedOwnership.queueRowId,
    stampedOwnership.project,
    stampedOwnership.runToken,
    stampedOwnership.intentToken,
    stampedOwnership.launchAttemptId,
    stampedOwnership.sessionId,
    stampedOwnership.runnerType,
    stampedOwnership.pid,
    stampedOwnership.processStartIdentity,
    stampedOwnership.serverInstanceId,
    stampedOwnership.leaseDeadline,
    stampedOwnership.maxAttemptDeadline,
    startedAt,
    new Date(now).toISOString(),
  );

  const launchGrant = { ...stampedOwnership, processStartIdentity: '' };
  const review = requestRuntimeReview(db, { grant: launchGrant, now, responsive: true });
  assert.equal(review.ok, true);
  assert.equal(review.requested, true);
  assert.equal(review.state.processStartIdentity, stampedOwnership.processStartIdentity);
  db.close();
});

test('all ownership tuple consumers use the one shared comparator', async () => {
  const sourceRoot = join(process.cwd(), 'src');
  const helperPath = join(sourceRoot, 'ownership-grant-comparator.js');
  const helperSource = readFileSync(helperPath, 'utf8');
  const consumers = [
    'agent-pty-broker-child.js',
    'runtime-review.js',
    'verified-process-ownership.js',
  ].map(file => readFileSync(join(sourceRoot, file), 'utf8'));

  assert.equal((helperSource.match(/export function ownershipTupleMismatches\s*\(/g) || []).length, 1);
  for (const source of consumers) assert.match(source, /ownershipTupleMismatches|ownershipTuplesMatch/);
  for (const obsolete of ['sameGrant', 'exactGrantMismatch', 'expectedOwnershipMismatches']) {
    assert.equal(consumers.some(source => source.includes(`function ${obsolete}`)), false);
  }

  const { OWNERSHIP_GRANT_FIELDS, ownershipTupleMismatches } = await import('../src/ownership-grant-comparator.js');
  const base = grantFor(68_672, { processStartIdentity: 'start-a' });
  assert.deepEqual(ownershipTupleMismatches(base, { ...base, processStartIdentity: '' }), []);
  assert.deepEqual(ownershipTupleMismatches({ ...base, processStartIdentity: '' }, base), []);
  assert.deepEqual(ownershipTupleMismatches(base, { ...base, processStartIdentity: 'start-b' }), ['processStartIdentity']);
  for (const field of OWNERSHIP_GRANT_FIELDS.filter(field => field !== 'processStartIdentity')) {
    const changed = { ...base, [field]: ['queueRowId', 'pid'].includes(field) ? base[field] + 1 : `${base[field]}-other` };
    assert.deepEqual(ownershipTupleMismatches(base, changed), [field], `${field} must remain fenced`);
  }
});
