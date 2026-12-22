import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { abandonBlockedRunIntegration, makeIsolationClaimHook } from '../src/worktree-run-isolation.js';
import {
  SLOT_OWNERSHIP_ESCALATION_OWNER,
  SLOT_OWNERSHIP_DIVERGENCE_CLASSES,
  SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS,
  SLOT_RECONCILER_FAILURE_POINTS,
  ensureSlotOwnershipReconcilerSchema,
  inspectSlotOwnershipProtection,
  listSlotOwnershipEscalations,
  reconcileSlotOwnershipInvariant,
} from '../src/slot-ownership-reconciler.js';

const FAKE_NOW = Date.parse('2030-01-01T00:00:00.000Z');
const OLD = '2029-12-31T23:50:00.000Z';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    metadata TEXT,
    launch_attempt_id TEXT
  );`);
  ensureSlotOwnershipReconcilerSchema(db);
  return db;
}

function ownership(queueRowId, slotId, token = `token-${queueRowId}`) {
  return {
    slug: 'orbit',
    queueRowId,
    runToken: token,
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
    runBranch: `run/q${queueRowId}`,
    worktreePath: `C:/fake/slot-${slotId}`,
    slotId,
    claimedAt: OLD,
  };
}

function addPrompt(db, id, status = 'running') {
  db.prepare('INSERT INTO prompts (id, project, status, metadata, launch_attempt_id) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'orbit', status, '{}', `attempt-${id}`);
}

function addSlot(db, {
  slotId,
  queueRowId = null,
  token = queueRowId == null ? null : `token-${queueRowId}`,
  state = 'owned',
  pid = queueRowId == null ? null : 9000 + queueRowId,
  startedAt = pid == null ? null : `${pid}:start`,
} = {}) {
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(slotId, `C:/fake/slot-${slotId}`, state, queueRowId, token, pid, startedAt, OLD, OLD);
}

function addLifecycle(db, {
  queueRowId,
  slotId,
  token = `token-${queueRowId}`,
  state = 'running',
  pid = 9000 + queueRowId,
  startedAt = pid == null ? null : `${pid}:start`,
} = {}) {
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid,
     owner_process_started_at, created_at, updated_at)
    VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?)`)
    .run(queueRowId, state, JSON.stringify(ownership(queueRowId, slotId, token)), pid, startedAt, OLD, OLD);
}

const cleanProtection = async () => ({
  rootedService: false,
  unintegrated: false,
  diagnostics: [],
});

const noPhysicalReset = async () => {};

function addOpenEscalation(db, {
  divergenceClass,
  slotId = null,
  queueRowId = null,
  key = `${divergenceClass}:${slotId ?? 'missing'}:${queueRowId ?? 'ownerless'}`,
} = {}) {
  db.prepare(`INSERT INTO worktree_slot_ownership_escalations
    (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status,
     named_owner, action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
    VALUES (?, 'orbit', ?, ?, ?, 'open', ?, 'Inspect fixture.', 'Fixture assertion.', ?, ?, ?, NULL)`)
    .run(key, slotId, queueRowId, divergenceClass, SLOT_OWNERSHIP_ESCALATION_OWNER,
      '2030-01-01T00:01:30.000Z', OLD, OLD);
}

test('#6297 surfaces persistent-service scan diagnostics with the protection result', async () => {
  const result = await inspectSlotOwnershipProtection({
    candidate: { worktreePath: 'C:/missing-slot', queueRowId: null },
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
    detectPersistentServices: async () => ({
      services: [],
      diagnostics: [{ error: 'pm2 scan unavailable: ENOENT' }],
    }),
  });

  assert.ok(result.diagnostics.includes('pm2 scan unavailable: ENOENT'));
});

test('slot inspection does not mistake its own pending Git child for a rooted workload', async () => {
  let gitPending = false;
  let gitCompleted = false;
  const result = await inspectSlotOwnershipProtection({
    candidate: { worktreePath: process.cwd(), queueRowId: 42,
      ownership: { runBranch: 'run/q42', baselineCommit: 'a'.repeat(40) } },
    projectRoot: process.cwd(),
    runGit: async (_cwd, args) => {
      gitPending = true;
      await new Promise(resolve => setImmediate(resolve));
      gitPending = false;
      gitCompleted = true;
      return { ok: true, status: 0, stdout: args[0] === 'rev-parse' ? 'a'.repeat(40) : '' };
    },
    detectWorktreeProcesses: async () => ({
      processes: gitPending || !gitCompleted ? [{ pid: 123, command: 'git status' }] : [], diagnostics: [],
    }),
    detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
  });
  assert.equal(result.rootedService, false);
  assert.equal(result.livenessProbe, 'confirmed-clear');
  assert.equal(result.integrationStatus, 'integrated');
  assert.deepEqual(result.diagnostics, []);
});

test('integration proof falls back to the configured canonical ref, never checkout HEAD', async () => {
  const calls = [];
  const runGit = async (_cwd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'show-ref') return { ok: true, status: 0, stdout: '' };
    if (args[0] === 'rev-parse' && String(args[2]).startsWith('refs/heads/run/q42')) {
      return { ok: true, status: 0, stdout: `${'b'.repeat(40)}\n` };
    }
    if (args[0] === 'rev-parse' && String(args[2]).startsWith('refs/heads/main')) {
      return { ok: true, status: 0, stdout: `${'c'.repeat(40)}\n` };
    }
    if (args[0] === 'merge-base') return { ok: true, status: 0, stdout: '' };
    return { ok: false, status: 1, stdout: '', stderr: 'unexpected command' };
  };
  const result = await inspectSlotOwnershipProtection({
    candidate: {
      worktreePath: 'C:/missing-slot',
      queueRowId: 42,
      ownership: { runBranch: 'run/q42', baselineCommit: 'a'.repeat(40) },
    },
    projectRoot: 'C:/project',
    canonicalRef: 'refs/heads/main',
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
    runGit,
  });

  assert.equal(result.integrationStatus, 'integrated');
  assert.equal(result.canonicalRef, 'refs/heads/main');
  assert.equal(calls.some(call => call.includes('symbolic-ref') || call.endsWith(' HEAD')), false);
});

function assertMatchedOrRetired(db, queueRowId, slotId) {
  const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get('orbit', slotId);
  const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(queueRowId);
  if (slot.state === 'available') {
    assert.equal(slot.owner_queue_row_id, null);
    assert.ok(!lifecycle || lifecycle.state === 'cleaned');
    return;
  }
  const record = JSON.parse(lifecycle.ownership_json);
  assert.equal(Number(slot.owner_queue_row_id), queueRowId);
  assert.equal(record.queueRowId, queueRowId);
  assert.equal(record.slotId, slotId);
  assert.equal(record.runToken, slot.owner_run_token);
}

test('#6295 repairs all four observed owner divergences and converges on the second sweep', async () => {
  const db = fixture();
  try {
    addPrompt(db, 501, 'running');
    addSlot(db, { slotId: 1, queueRowId: 501, pid: 9501 });
    addLifecycle(db, { queueRowId: 501, slotId: 1, pid: 9501 });

    addPrompt(db, 502, 'running');
    addSlot(db, { slotId: 2, queueRowId: 502, pid: null });
    addLifecycle(db, { queueRowId: 502, slotId: 2, pid: null });

    addPrompt(db, 503, 'running');
    addSlot(db, { slotId: 3, queueRowId: 503, pid: null });
    addLifecycle(db, { queueRowId: 503, slotId: 3, state: 'cleaned', pid: null });

    addPrompt(db, 504, 'completed');
    addSlot(db, { slotId: 4, queueRowId: 504, pid: null });
    addLifecycle(db, { queueRowId: 504, slotId: 4, pid: null });

    // Keep the full-pool invariant outside this fixture: the fifth row proves
    // capacity exists while the four divergent owners are repaired.
    addSlot(db, { slotId: 5, queueRowId: null, state: 'available', pid: null });

    const options = {
      db,
      graceMs: 0,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: cleanProtection,
      prepareRelease: noPhysicalReset,
    };
    const first = await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW });
    assert.equal(first.repaired.length, 4);
    assert.equal(first.escalated.length, 0);
    assert.equal(first.divergenceCounts['dead-owner-pid'], 1);
    assert.equal(first.divergenceCounts['null-owner-pid'], 3);
    assert.equal(first.divergenceCounts['cleaned-lifecycle-owned-slot'], 1);
    assert.equal(first.divergenceCounts['terminal-queue-owner'], 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state = 'available'").get().count, 5);

    const second = await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW + 1_000 });
    assert.deepEqual(second.divergenceCounts, {});
    assert.equal(second.repaired.length, 0);
    assert.equal(second.escalated.length, 0);
  } finally {
    db.close();
  }
});

test('#6295 abandoned blocked integration retains a repair key after clearing active ownership', async () => {
  const db = fixture();
  try {
    addPrompt(db, 505, 'finalizing_blocked');
    addSlot(db, { slotId: 1, queueRowId: 505, pid: null });
    addLifecycle(db, { queueRowId: 505, slotId: 1, state: 'finalizing', pid: null });

    const abandoned = abandonBlockedRunIntegration(db, 505, { actor: 'fixture' });
    assert.equal(abandoned.ok, true);
    const parked = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(parked.state, 'cleanup-pending');
    assert.equal(parked.owner_queue_row_id, null);
    assert.equal(Number(parked.released_from_queue_row_id), 505);

    const options = {
      db,
      graceMs: 0,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: async () => ({
        rootedService: false,
        unintegrated: true,
        diagnostics: [],
      }),
      prepareRelease: noPhysicalReset,
    };
    const first = await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW });
    assert.equal(first.repaired.length, 1);
    assert.equal(first.escalated.length, 0);
    const released = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(released.state, 'available');
    assert.equal(released.released_from_queue_row_id, null);

    const second = await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW + 1_000 });
    assert.deepEqual(second.divergenceCounts, {});
  } finally {
    db.close();
  }
});

test('fake-clock sweep converges every safe audit divergence and retains one rooted-service escalation', async () => {
  const db = fixture();
  try {
    // missing lifecycle
    addPrompt(db, 101, 'failed');
    addSlot(db, { slotId: 1, queueRowId: 101 });
    // missing slot
    addPrompt(db, 102, 'failed');
    addLifecycle(db, { queueRowId: 102, slotId: 2 });
    // terminal owner
    addPrompt(db, 103, 'failed');
    addSlot(db, { slotId: 3, queueRowId: 103 });
    addLifecycle(db, { queueRowId: 103, slotId: 3 });
    // null/dead PID
    addPrompt(db, 104, 'running');
    addSlot(db, { slotId: 4, queueRowId: 104, pid: null });
    addLifecycle(db, { queueRowId: 104, slotId: 4, pid: null });
    // token mismatch
    addPrompt(db, 105, 'running');
    addSlot(db, { slotId: 5, queueRowId: 105, token: 'slot-token-105' });
    addLifecycle(db, { queueRowId: 105, slotId: 5, token: 'lifecycle-token-105' });
    // cleaned lifecycle plus owned slot
    addPrompt(db, 106, 'failed');
    addSlot(db, { slotId: 6, queueRowId: 106 });
    addLifecycle(db, { queueRowId: 106, slotId: 6, state: 'cleaned', pid: null });
    // rooted service on a nonterminal row remains protected
    addPrompt(db, 107, 'running');
    addSlot(db, { slotId: 7, queueRowId: 107 });
    addLifecycle(db, { queueRowId: 107, slotId: 7 });
    // ownerless unavailable slot: expired persisted grace + clean process/Git
    // proof means it is capacity debris and becomes available. It is never
    // inferred dead merely because owner_queue_row_id is NULL.
    addSlot(db, { slotId: 8, state: 'unavailable', queueRowId: null, pid: null });

    const result = await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      graceMs: 120_000,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: async ({ candidate }) => candidate.slot?.slot_id === 7
        ? { rootedService: true, services: [{ name: 'serve', ports: [4173, 3000] }], unintegrated: false, diagnostics: [] }
        : cleanProtection(),
      prepareRelease: noPhysicalReset,
    });

    assert.equal(result.repaired.length, 7, JSON.stringify({ repaired: result.repaired, retained: result.retained.map(item => item.reason) }));
    for (const slotId of [1, 3, 4, 5, 6, 8]) {
      const slot = db.prepare('SELECT state, owner_queue_row_id, owner_run_token FROM worktree_dependency_pool WHERE slot_id = ?').get(slotId);
      assert.equal(slot.state, 'available');
      assert.equal(slot.owner_queue_row_id, null);
      assert.equal(slot.owner_run_token, null);
    }
    for (const queueRowId of [101, 102, 103, 104, 105, 106]) {
      assert.equal(db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(queueRowId).state, 'cleaned');
    }
    const rootedSlot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 7').get();
    assert.equal(rootedSlot.state, 'owned');
    assert.equal(rootedSlot.owner_queue_row_id, 107);
    assert.equal(db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 107').get().state, 'running');

    let escalations = listSlotOwnershipEscalations(db);
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0].divergenceClass, 'rooted-service');
    assert.equal(escalations[0].namedOwner, SLOT_OWNERSHIP_ESCALATION_OWNER);
    assert.equal(Date.parse(escalations[0].retryAfter), FAKE_NOW + SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS);
    assert.match(escalations[0].action, /Stop or relocate/);

    await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW + 1_000,
      graceMs: 120_000,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: async ({ candidate }) => candidate.slot?.slot_id === 7
        ? { rootedService: true, services: [{ name: 'serve' }], unintegrated: false, diagnostics: [] }
        : cleanProtection(),
      prepareRelease: noPhysicalReset,
    });
    escalations = listSlotOwnershipEscalations(db);
    assert.equal(escalations.length, 1, 'a persistent rooted service must deduplicate to one actionable escalation');
    assert.equal(Date.parse(escalations[0].retryAfter), FAKE_NOW + SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS,
      'an early sweep must not slide the bounded retry forward forever');

    const telemetry = db.prepare(`SELECT metadata_json FROM worktree_isolation_telemetry
      WHERE event_type = 'slot-ownership-invariant-sweep' ORDER BY id LIMIT 1`).get();
    const counts = JSON.parse(telemetry.metadata_json).divergenceCounts;
    for (const divergenceClass of [
      'missing-lifecycle', 'missing-slot', 'terminal-queue-owner', 'null-owner-pid',
      'dead-owner-pid', 'token-mismatch', 'cleaned-lifecycle-owned-slot',
      'ownerless-slot', 'rooted-service',
    ]) assert.ok(counts[divergenceClass] > 0, `${divergenceClass} must be observable as a count`);
  } finally {
    db.close();
  }
});

test('unintegrated run work retains ownership and produces one bounded named escalation', async () => {
  const db = fixture();
  try {
    addPrompt(db, 201, 'running');
    addSlot(db, { slotId: 1, queueRowId: 201 });
    addLifecycle(db, { queueRowId: 201, slotId: 1 });
    await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: async () => ({ rootedService: false, unintegrated: true, runBranch: 'run/q201', diagnostics: [] }),
      prepareRelease: noPhysicalReset,
    });
    assertMatchedOrRetired(db, 201, 1);
    assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned');
    const [escalation] = listSlotOwnershipEscalations(db);
    assert.equal(escalation.divergenceClass, 'unintegrated-run-branch');
    assert.equal(escalation.namedOwner, SLOT_OWNERSHIP_ESCALATION_OWNER);
    assert.match(escalation.action, /Integrate or explicitly preserve run\/q201/);
  } finally {
    db.close();
  }
});

test('terminal null-pid owner retains a slot with a genuinely rooted process', async () => {
  const db = fixture();
  try {
    addPrompt(db, 210, 'completed');
    addSlot(db, { slotId: 1, queueRowId: 210, pid: null });
    addLifecycle(db, { queueRowId: 210, slotId: 1, pid: null });
    const result = await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: async () => ({
        rootedService: true,
        processes: [{ pid: 42, command: 'Orbit', cwd: 'C:/fake/slot-1' }],
        unintegrated: true,
        diagnostics: [],
      }),
      prepareRelease: noPhysicalReset,
    });
    assert.equal(result.repaired.length, 0);
    assert.equal(result.retained[0].reason, 'rooted-service');
    assert.equal(result.divergenceCounts['rooted-service'], 1);
    assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned');
    const lifecycle = db.prepare('SELECT state, ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = 210').get();
    assert.equal(lifecycle.state, 'running');
    assert.equal(JSON.parse(lifecycle.ownership_json).runBranch, 'run/q210', 'the run branch identity remains intact');
  } finally {
    db.close();
  }
});

test('a genuinely live terminal owner is retained as live-owner-divergence', async () => {
  const db = fixture();
  try {
    addPrompt(db, 211, 'completed');
    addSlot(db, { slotId: 1, queueRowId: 211 });
    addLifecycle(db, { queueRowId: 211, slotId: 1 });
    const result = await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      inspectProtection: cleanProtection,
      prepareRelease: noPhysicalReset,
    });
    assert.equal(result.repaired.length, 0);
    assert.equal(result.retained[0].reason, 'live-owner');
    assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned');
    assert.equal(listSlotOwnershipEscalations(db)[0].divergenceClass, 'live-owner-divergence');
  } finally {
    db.close();
  }
});

test('full pool with zero live owners becomes a loud actionable Needs You invariant after two sweeps', async () => {
  const db = fixture();
  try {
    for (const slotId of [1, 2, 3]) {
      const queueRowId = 220 + slotId;
      addPrompt(db, queueRowId, 'completed');
      addSlot(db, { slotId, queueRowId, pid: null });
      addLifecycle(db, { queueRowId, slotId, pid: null });
    }
    const logs = [];
    const options = {
      db,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      inspectProtection: cleanProtection,
      prepareRelease: async () => { throw new Error('fixture keeps the wedge present'); },
      log: message => logs.push(message),
    };
    await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW });
    assert.equal(listSlotOwnershipEscalations(db).filter(item => item.divergenceClass === 'full-pool-zero-live-owners').length, 0,
      'the first sweep records an observation without alarming');
    await reconcileSlotOwnershipInvariant({ ...options, now: FAKE_NOW + SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS });
    const invariant = listSlotOwnershipEscalations(db).filter(item => item.divergenceClass === 'full-pool-zero-live-owners');
    assert.equal(invariant.length, 3);
    assert.match(invariant[0].detail, /slot 1=q221.*slot 2=q222.*slot 3=q223/);
    const needsYou = buildNeedsYouEntries({ slotOwnershipEscalations: invariant });
    assert.equal(needsYou.length, 3);
    assert.deepEqual(needsYou[0].actions[0], { type: 'release-slot', slotId: 1, queueRowId: 221 });
    assert.ok(logs.some(line => /\[ERROR\].*full with zero live owners/i.test(line)));
  } finally {
    db.close();
  }
});

test('ancestry false is a clean unintegrated result, while an unreadable commit retains the slot as uncertain', async () => {
  const gitResult = (status, stdout = '', stderr = '') => ({
    ok: status === 0,
    status,
    stdout,
    stderr,
    error: status >= 128 ? new Error(stderr || `exit ${status}`) : null,
  });
  const runTip = 'b'.repeat(40);
  const canonicalTip = 'c'.repeat(40);
  const runCase = async (queueRowId, ancestorResult) => {
    const db = fixture();
    addPrompt(db, queueRowId, 'failed');
    addSlot(db, { slotId: 1, queueRowId });
    addLifecycle(db, { queueRowId, slotId: 1 });
    const runGit = async (_cwd, args) => {
      if (args[0] === 'show-ref') return gitResult(0);
      if (args[0] === 'rev-parse' && args.at(-1).startsWith('refs/heads/run/')) return gitResult(0, `${runTip}\n`);
      if (args[0] === 'rev-parse') return gitResult(0, `${canonicalTip}\n`);
      if (args[0] === 'merge-base') return ancestorResult;
      // #6817 — when ancestry answers "no", the proof asks the second honest
      // question: is this patch already upstream under a different sha? A "+"
      // line means it is not, which keeps this fixture's not-integrated case
      // exactly as it was.
      if (args[0] === 'cherry') return gitResult(0, `+ ${runTip}
`);
      throw new Error(`unexpected git command ${args.join(' ')}`);
    };
    const result = await reconcileSlotOwnershipInvariant({
      db,
      projectRootsBySlug: { orbit: 'C:/fake/project' },
      now: FAKE_NOW,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      runGit,
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      prepareRelease: noPhysicalReset,
    });
    return { db, result };
  };

  // Merge decision 2026-08-12 (Chris): a TERMINAL owner gives the slot back.
  // This case originally asserted the slot stays `owned` so unintegrated work
  // could not be lost. #6280 releases it instead, and #6267 is what makes that
  // safe — staged content is salvaged to a ref before a slot is ever reused, and
  // the release path preserves the run branch. Holding the slot did not protect
  // the work; it wedged the queue with no automatic recovery, twice in one hour
  // on 2026-08-12. The branch assertion below is the thing that actually matters
  // and it still holds.
  const notIntegrated = await runCase(211, gitResult(1));
  try {
    assert.equal(notIntegrated.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'available');
    assert.equal(notIntegrated.db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get().owner_queue_row_id, null);
    const lifecycle = notIntegrated.db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = 211').get();
    assert.equal(JSON.parse(lifecycle.ownership_json).runBranch, 'run/q211', 'the run branch identity survives the release');
  } finally {
    notIntegrated.db.close();
  }

  // An unreadable commit is not a proven preservation state. Retain the slot
  // until inspection can prove what must be preserved before physical reuse.
  const unknown = await runCase(212, gitResult(128, '', 'fatal: Not a valid object name'));
  try {
    assert.equal(unknown.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned');
    assert.equal(unknown.db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get().owner_queue_row_id, 212);
    const lifecycle = unknown.db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = 212').get();
    assert.equal(JSON.parse(lifecycle.ownership_json).runBranch, 'run/q212', 'the retained run branch identity remains intact');
    assert.equal(unknown.result.retained[0].reason, 'worktree-inspection-uncertain');
  } finally {
    unknown.db.close();
  }
});

test('three safely repaired ownerless slots accept three distinct atomic claims', async () => {
  const db = fixture();
  try {
    for (const slotId of [1, 2, 3]) addSlot(db, { slotId, state: 'unavailable', queueRowId: null, pid: null });
    await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      graceMs: 120_000,
      inspectProtection: cleanProtection,
      prepareRelease: noPhysicalReset,
    });
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state = 'available'").get().count, 3);

    const claim = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: 'C:/fake',
      canonicalRef: 'refs/heads/master',
      baselineCommit: 'a'.repeat(40),
      dependencyMode: 'pool',
    });
    for (const queueRowId of [401, 402, 403]) {
      addPrompt(db, queueRowId, 'running');
      const claimed = claim(db, queueRowId);
      assert.equal(claimed.slug, 'orbit');
      assert.equal(claimed.queueRowId, queueRowId);
    }
    const owners = db.prepare("SELECT slot_id, owner_queue_row_id FROM worktree_dependency_pool WHERE state = 'owned' ORDER BY slot_id").all();
    assert.deepEqual(owners.map(row => ({ ...row })), [
      { slot_id: 1, owner_queue_row_id: 401 },
      { slot_id: 2, owner_queue_row_id: 402 },
      { slot_id: 3, owner_queue_row_id: 403 },
    ]);
  } finally {
    db.close();
  }
});

test('#6995 re-evaluates every historical divergence class without mutating a clean slot', async () => {
  const db = fixture();
  try {
    for (const [index, divergenceClass] of SLOT_OWNERSHIP_DIVERGENCE_CLASSES.entries()) {
      const slotId = index + 1;
      addSlot(db, { slotId, state: 'available', queueRowId: null, pid: null });
      addOpenEscalation(db, { divergenceClass, slotId, key: `historical:${divergenceClass}` });
    }
    const beforeSlots = db.prepare(`SELECT slot_id, state, owner_queue_row_id, owner_run_token, owner_pid
      FROM worktree_dependency_pool ORDER BY slot_id`).all().map(row => ({ ...row }));

    const result = await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      inspectProtection: cleanProtection,
      prepareRelease: noPhysicalReset,
    });

    assert.deepEqual(result.escalationCountsBefore, Object.fromEntries(
      SLOT_OWNERSHIP_DIVERGENCE_CLASSES.map(divergenceClass => [divergenceClass, 1])),
      'the sweep reports the complete before count by divergence class');
    assert.deepEqual(result.escalationCountsAfter, {},
      'all historical assertions clear only after the current clean state is observed');
    const afterSlots = db.prepare(`SELECT slot_id, state, owner_queue_row_id, owner_run_token, owner_pid
      FROM worktree_dependency_pool ORDER BY slot_id`).all().map(row => ({ ...row }));
    assert.deepEqual(afterSlots, beforeSlots, 'escalation bookkeeping never releases, resets, or rebuilds a slot');
    const resolutions = db.prepare(`SELECT divergence_class, status, resolution_reason
      FROM worktree_slot_ownership_escalations ORDER BY divergence_class`).all();
    assert.equal(resolutions.length, SLOT_OWNERSHIP_DIVERGENCE_CLASSES.length);
    for (const resolution of resolutions) {
      assert.equal(resolution.status, 'resolved', resolution.divergence_class);
      assert.match(resolution.resolution_reason, /condition-cleared|slot-rebuilt/,
        `${resolution.divergence_class} records why it resolved`);
    }
  } finally {
    db.close();
  }
});

test('#6995 resolves a NULL queue owner escalation after a later clean slot observation', async () => {
  const db = fixture();
  try {
    addSlot(db, { slotId: 1, state: 'unavailable', queueRowId: null, pid: null });
    await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW,
      inspectProtection: async () => ({ rootedService: true, unintegrated: false, diagnostics: [] }),
      prepareRelease: noPhysicalReset,
    });
    const raised = db.prepare(`SELECT * FROM worktree_slot_ownership_escalations
      WHERE divergence_class = 'rooted-service' AND queue_row_id IS NULL`).get();
    assert.ok(raised, 'the ownerless row raises an auditable NULL-owner escalation');

    // Another recovery path has rebuilt the slot. The next sweep only updates
    // escalation bookkeeping; it must not perform a second slot operation.
    db.prepare(`UPDATE worktree_dependency_pool SET state = 'available', owner_queue_row_id = NULL,
      released_from_queue_row_id = NULL, owner_run_token = NULL, owner_pid = NULL,
      owner_process_started_at = NULL WHERE slot_id = 1`).run();
    const before = { ...db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get() };
    const result = await reconcileSlotOwnershipInvariant({
      db,
      now: FAKE_NOW + 1_000,
      inspectProtection: cleanProtection,
      prepareRelease: async () => { throw new Error('resolution must not prepare a slot release'); },
    });
    const after = { ...db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get() };
    assert.deepEqual(after, before, 'resolving the NULL-owner escalation does not change the slot');
    assert.equal(result.escalationCountsBefore['rooted-service'], 1);
    assert.equal(result.escalationCountsAfter['rooted-service'], undefined);
    const resolved = db.prepare('SELECT status, resolution_reason FROM worktree_slot_ownership_escalations WHERE id = ?')
      .get(raised.id);
    assert.equal(resolved.status, 'resolved');
    assert.match(resolved.resolution_reason, /slot-rebuilt/);
  } finally {
    db.close();
  }
});

test('every post-claim failure point preserves a matched ownership pair or an atomically retired pair', async () => {
  for (const failurePoint of SLOT_RECONCILER_FAILURE_POINTS) {
    const db = fixture();
    try {
      addPrompt(db, 301, 'failed');
      addSlot(db, { slotId: 1, queueRowId: 301 });
      addLifecycle(db, { queueRowId: 301, slotId: 1 });
      const initialStatus = db.prepare('SELECT status FROM prompts WHERE id = 301').get().status;
      let injected = false;
      await assert.rejects(
        reconcileSlotOwnershipInvariant({
          db,
          now: FAKE_NOW,
          verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
          inspectProtection: cleanProtection,
          prepareRelease: noPhysicalReset,
          failureInjector(point) {
            if (!injected && point === failurePoint) {
              injected = true;
              throw new Error(`injected ${point}`);
            }
          },
        }),
        new RegExp(`injected ${failurePoint}`),
      );
      assert.equal(injected, true, `${failurePoint} must be reachable`);
      assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 301').get().status, initialStatus,
        'the reconciler never makes an unmatched queue status transition');
      assertMatchedOrRetired(db, 301, 1);
    } finally {
      db.close();
    }
  }
});
