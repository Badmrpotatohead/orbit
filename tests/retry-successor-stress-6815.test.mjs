import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

// Approvals are minted by the production authority, which reads the live project
// registry. Point it at a hermetic config before any Orbit module loads, so the
// fixtures below approve through paths production accepts (a native confirmation
// for a human approval, the project policy for an automated one) instead of the
// refused anonymous dashboard call, and so the policy cases never read the
// operator's real project settings.
const root = mkdtempSync(join(tmpdir(), 'orbit-retry-stress-'));
const configDir = join(root, 'config');
mkdirSync(configDir);
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {},
  projects: { orbit: { path: root, settings: { dispatchWithoutHumanApproval: false } } } }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handles close on exit. */ } });

const {
  approveQueueRow,
  ensureDispatchApprovalSchema,
  resolveDispatchApproval,
} = await import('../src/dispatch-approval-authority.js');
const { resolveDependencySatisfaction } = await import('../src/dependency-satisfaction.js');
const { terminateSpawnedTreeBeforeUnwind } = await import('../src/spawn/spawn-claude-code.js');
const {
  createRetrySuccessorWithDb,
  ensureRetrySuccessorSchema,
  settleLegacyRetryFencesWithDb,
} = await import('../src/retry-successor.js');
const config = await import('../src/config.js');
// Settle the fixture config's migrations here. They include seeding the project's
// prompt-number counter, which needs the queue store, and a load that still has to
// save cannot run inside the native approval's config lock: it times out waiting.
const queue = await import('../src/queue.js');
await queue.initQueue();
for (let pass = 0; pass < 3; pass += 1) config.loadConfig();
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');

// A real human approval: the same native confirmation service Orbit's main
// process owns, with the confirmation auto-accepted by the test.
async function nativeApprove(db, rowId, project = 'orbit') {
  const native = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
  const result = await native.execute(native.prepare({ action: 'approve', project, rowIds: [rowId] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function stressDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT,
      status TEXT NOT NULL,
      retries INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      depends_on TEXT,
      expected_outcome TEXT NOT NULL DEFAULT 'commit',
      outcome_paths TEXT NOT NULL DEFAULT '[]',
      coordinator_id INTEGER,
      coordinator_answer INTEGER,
      root_queue_row_id INTEGER,
      parent_queue_row_id INTEGER,
      retry_of_queue_id INTEGER,
      replaced_by_queue_id INTEGER,
      fresh_baseline_redispatch INTEGER NOT NULL DEFAULT 0,
      launch_failure_count INTEGER NOT NULL DEFAULT 0,
      hard_provisioning_failure_streak INTEGER NOT NULL DEFAULT 0,
      settled_timeout_at_cap_streak INTEGER NOT NULL DEFAULT 0,
      lifecycle_reap_count INTEGER NOT NULL DEFAULT 0,
      launch_attempt_id TEXT,
      launch_state TEXT,
      launch_stage TEXT,
      launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT,
      launch_stage_reason TEXT,
      claimed_by TEXT,
      lease_started_at TEXT,
      expected_worktree TEXT,
      owner_pid INTEGER,
      owner_session_id TEXT,
      state_entered_at TEXT,
      state_deadline_at TEXT,
      next_recheck_at TEXT,
      error TEXT,
      stderr TEXT,
      terminal_reason TEXT,
      verdict TEXT,
      review_ack INTEGER DEFAULT 0,
      review_skipped INTEGER DEFAULT 0,
      review_status TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureDispatchApprovalSchema(db);
  ensureRetrySuccessorSchema(db);
  db.exec(`
    CREATE UNIQUE INDEX idx_prompts_project_number
      ON prompts(project, prompt_number)
     WHERE prompt_number IS NOT NULL
       AND status NOT IN ('cancelled', 'superseded', 'failed', 'cleared_error');
  `);
  return db;
}

test('ten rapid Retry calls create one clean launchable successor and preserve audit truth', async () => {
  const db = stressDb();
  const originalMetadata = {
    complexity: 'high',
    attachments: [{ path: 'context/evidence.png', mime: 'image/png' }],
    heartbeat: { enrolled: true, path: '.orbit/heartbeat.json' },
    worktreeRunOwnership: { worktreePath: 'C:/old/run-q6802', runToken: 'old-run-token', slotId: 'slot-2' },
    browserVerification: { profile: 'C:/Users/operator/Chrome', pid: 4400 },
    cleanupEvidence: { pids: [4400, 5500], worktrees: ['one', 'two', 'three'] },
  };
  const insert = db.prepare(`INSERT INTO prompts (
    project, content, metadata, status, model, prompt_number, authoritative_prompt_number,
    depends_on, expected_outcome, outcome_paths, root_queue_row_id
  ) VALUES ('orbit', ?, ?, 'pending_approval', 'gpt-explicit', '6802', '6802', '["#6799"]', 'commit', '["src/retry.js"]', NULL)`)
    .run('[Orbit] Prompt #6802 — retry me\ncomplexity: high\ndepends_on: #6799', JSON.stringify(originalMetadata));
  const predecessorId = Number(insert.lastInsertRowid);
  for (const fixtureNumber of ['51420', '51421', '51422', '1000000000000001', '9007199254740991', '9999999999999999']) {
    db.prepare(`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'numbering fixture', 'failed', ?)`).run(fixtureNumber);
  }
  db.prepare('UPDATE prompts SET root_queue_row_id = ? WHERE id = ?').run(predecessorId, predecessorId);
  await nativeApprove(db, predecessorId);
  const originalTerminalReason = JSON.stringify({ state: 'FAILED', evidence: { recoveryRef: 'refs/orbit/recovery/q6802/one' } });
  db.prepare(`UPDATE prompts SET
    status = 'launch_failed', retries = 3, launch_failure_count = 3,
    launch_attempt_id = 'attempt-old', launch_state = 'terminal', launch_stage = 'process_registration',
    expected_worktree = 'C:/old/run-q6802', owner_pid = 4400, owner_session_id = 'old-session',
    error = 'registration failed', stderr = 'old PTY continued output', terminal_reason = ?
    WHERE id = ?`).run(originalTerminalReason, predecessorId);

  const surfaces = ['pipeline', 'needs-you', 'queue', 'mobile', 'pipeline', 'queue', 'mobile', 'needs-you', 'pipeline', 'queue'];
  const results = surfaces.map(surface => createRetrySuccessorWithDb(db, predecessorId, {
    reason: `${surface}-retry`,
    project: 'orbit',
    projectPolicy: { enabled: false },
    nodeIdentity: 'stress-node',
  }));
  assert.ok(results.every(result => result.ok));
  assert.equal(new Set(results.map(result => result.newId)).size, 1);
  assert.equal(results.filter(result => !result.idempotent).length, 1);

  const successorId = results[0].newId;
  const successors = db.prepare('SELECT * FROM prompts WHERE retry_of_queue_id = ?').all(predecessorId);
  assert.equal(successors.length, 1);
  const successor = successors[0];
  assert.equal(successor.id, successorId);
  // The successor gets its own suffix at creation (6802 is held by the
  // superseded predecessor). This assertion previously demanded the copied
  // '6802', which the dispatch claim then suffixed after approval and so voided
  // the approval (q12590, 2026-10-01). Dependents still resolve through
  // replaced_by_queue_id, as the dependency checks below show.
  assert.equal(successor.prompt_number, '6802a');
  assert.equal(successor.authoritative_prompt_number, '6802a');
  assert.match(successor.content, /^\[Orbit\] Prompt #6802a — retry me/);
  assert.equal(successor.depends_on, '["#6799"]');
  // #7571 — the successor no longer inherits the predecessor's model column. A
  // value there describes the finished attempt (a direct write here, an Orbit
  // tier stamp in the 2026-09-16 Image Studio loop), so the retry re-resolves
  // its model through current routing at launch. This assertion previously
  // demanded the copied column value 'gpt-explicit'.
  assert.equal(successor.model, null);
  assert.equal(successor.expected_outcome, 'commit');
  assert.equal(successor.outcome_paths, '["src/retry.js"]');
  assert.equal(successor.retries, 0);
  assert.equal(successor.launch_failure_count, 0);
  assert.equal(successor.launch_attempt_id, null);
  assert.equal(successor.owner_pid, null);
  assert.equal(successor.owner_session_id, null);
  assert.equal(successor.expected_worktree, null);
  assert.equal(successor.status, 'pending');

  const successorMetadata = JSON.parse(successor.metadata);
  assert.deepEqual(successorMetadata.attachments, originalMetadata.attachments);
  assert.deepEqual(successorMetadata.heartbeat, originalMetadata.heartbeat);
  assert.equal(successorMetadata.worktreeRunOwnership, undefined);
  assert.equal(successorMetadata.browserVerification, undefined);
  assert.equal(successorMetadata.retryFence, undefined);
  assert.equal(successorMetadata.modelColumnSource, undefined);
  const successorApproval = resolveDispatchApproval(successor, { db, projectPolicy: { enabled: false } });
  assert.equal(successorApproval.authority, 'human_approved');

  const predecessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
  assert.equal(predecessor.status, 'superseded');
  assert.equal(predecessor.replaced_by_queue_id, successorId);
  assert.equal(predecessor.launch_state, 'terminal');
  assert.equal(predecessor.error, 'registration failed');
  assert.equal(predecessor.stderr, 'old PTY continued output');
  assert.equal(predecessor.launch_attempt_id, 'attempt-old');
  const predecessorMetadata = JSON.parse(predecessor.metadata);
  assert.equal(predecessorMetadata.worktreeRunOwnership.runToken, 'old-run-token');
  assert.equal(predecessorMetadata.retrySuperseded.originalTerminalReason, originalTerminalReason);
  const audit = db.prepare('SELECT * FROM prompt_retry_successor_audit WHERE predecessor_queue_row_id = ?').get(predecessorId);
  assert.equal(audit.successor_queue_row_id, successorId);
  assert.match(audit.predecessor_evidence_json, /old PTY continued output/);

  const waiting = resolveDependencySatisfaction({ dependency: '6802', queueRows: [predecessor, successor] });
  assert.equal(waiting.satisfied, false);
  // #7271 unified supersession outcome resolution: a pending successor holds its
  // dependents with this reason (dependency-partial-commit-gate-5162 asserts it too).
  assert.equal(waiting.reason, 'queue-successor-pending');

  db.prepare(`UPDATE prompts SET status = 'completed', terminal_reason = ? WHERE id = ?`)
    .run(JSON.stringify({ state: 'SHIPPED' }), successorId);
  const shippedSuccessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(successorId);
  const released = resolveDependencySatisfaction({ dependency: '6802', queueRows: [predecessor, shippedSuccessor] });
  assert.equal(released.satisfied, true);
  assert.equal(released.resolvedState, 'SHIPPED');
  db.close();
});

test('fresh retries inherit human and policy approval across terminal predecessor statuses', async () => {
  const db = stressDb();
  const statuses = ['launch_failed', 'failed', 'partial', 'evidence_incomplete', 'superseded', 'finalizing_blocked'];

  async function addRow(promptNumber, status, { approved = false, policy = false } = {}) {
    const result = db.prepare(`INSERT INTO prompts (
      project, content, metadata, status, prompt_number, authoritative_prompt_number, root_queue_row_id
    ) VALUES ('orbit', ?, '{}', ?, ?, ?, NULL)`).run(
      `[Orbit] Prompt #${promptNumber} — retry approval ${status}
complexity: low

Body.`,
      approved ? 'pending_approval' : status,
      promptNumber,
      promptNumber,
    );
    const id = Number(result.lastInsertRowid);
    db.prepare('UPDATE prompts SET root_queue_row_id = ? WHERE id = ?').run(id, id);
    if (approved) {
      if (policy) {
        const receipt = approveQueueRow(db, {
          rowId: id,
          actor: 'system:project-policy',
          surface: 'policy_claim',
          eventType: 'auto_approved_by_policy',
          policySettingKey: 'dispatchWithoutHumanApproval',
          policySettingValue: 'true',
          nodeIdentity: 'retry-test-node',
        });
        assert.equal(receipt.ok, true, receipt.error);
      } else {
        await nativeApprove(db, id);
      }
      db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, id);
    }
    return id;
  }

  for (const [index, status] of statuses.entries()) {
    const predecessorId = await addRow(`7246${index}`, status, { approved: true });
    const result = createRetrySuccessorWithDb(db, predecessorId, {
      project: 'orbit',
      projectPolicy: { enabled: false },
      nodeIdentity: 'retry-test-node',
    });
    assert.equal(result.ok, true, `${status}: ${result.code || result.error || 'retry failed'}`);
    assert.equal(result.approvalInherited, true, status);
    assert.equal(result.successor.status, 'pending', status);
    const receipt = db.prepare(
      'SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY approved_at, id',
    ).all(result.newId).at(-1);
    assert.equal(receipt.event_type, 'approved', status);
    assert.equal(receipt.actor, `approved-by-inheritance-from q${predecessorId}`, status);
    assert.equal(receipt.queue_row_id, result.newId, status);
  }

  const neverApprovedId = await addRow('72470', 'failed');
  const neverApproved = createRetrySuccessorWithDb(db, neverApprovedId, {
    project: 'orbit',
    projectPolicy: { enabled: false },
  });
  assert.equal(neverApproved.ok, true);
  assert.equal(neverApproved.approvalInherited, false);
  assert.equal(neverApproved.successor.status, 'pending_approval');
  assert.equal(neverApproved.successor.approval_receipt_id, null);

  // The project policy can only be switched on by a native confirmation.
  const natives = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
  await natives.execute(natives.prepare({ action: 'enable-policy', project: 'orbit' }));
  const setPolicy = enabled => config.mutateConfig(cfg => { cfg.projects.orbit.settings.dispatchWithoutHumanApproval = enabled; });
  const policyId = await addRow('72471', 'failed', { approved: true, policy: true });
  const policyRetry = createRetrySuccessorWithDb(db, policyId, {
    project: 'orbit',
    projectPolicy: {
      enabled: true,
      settingKey: 'dispatchWithoutHumanApproval',
      observedValue: true,
    },
    nodeIdentity: 'retry-test-node',
  });
  assert.equal(policyRetry.ok, true);
  assert.equal(policyRetry.approvalInherited, true);
  assert.equal(policyRetry.successor.status, 'pending');
  const policyReceipt = db.prepare(
    'SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY approved_at, id',
  ).all(policyRetry.newId).at(-1);
  assert.equal(policyReceipt.event_type, 'auto_approved_by_policy');
  assert.equal(policyReceipt.actor, `approved-by-inheritance-from q${policyId}`);
  assert.equal(policyReceipt.policy_setting_key, 'dispatchWithoutHumanApproval');
  assert.equal(resolveDispatchApproval(policyRetry.successor, {
    db,
    projectPolicy: { enabled: true },
  }).authority, 'policy_auto_approved');
  setPolicy(false);

  db.close();
});

test('retry HTTP routes log creation exceptions and expose only a sanitized error', () => {
  const source = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const start = source.indexOf('function _createFreshRetryForRoute');
  const end = source.indexOf('// Shared manual-door maintenance entry point', start);
  const retryRouteHelpers = source.slice(start, end);
  assert.match(retryRouteHelpers, /logRouteException\(routeLabel, error, \{ rowId: row\?\.id \}\)/);
  assert.match(retryRouteHelpers, /message: notRetryable \? 'This prompt is not currently retryable\.' : 'Orbit could not create the retry successor\.'/);
  assert.doesNotMatch(retryRouteHelpers, /message:\s*error\?\.message/);
});

test('legacy failed fences q11315 and q11316 settle terminal with readable diagnostics and can be retried', () => {
  const db = stressDb();
  db.exec(`CREATE TABLE supersede_disposition_operations (
    disposition_operation_id TEXT PRIMARY KEY,
    error_json TEXT,
    evidence_json TEXT
  )`);
  db.prepare(`INSERT INTO supersede_disposition_operations
    (disposition_operation_id, error_json, evidence_json) VALUES (?, ?, ?)`)
    .run('e7f5cd18', JSON.stringify({ code: 'SUPERSEDE_RECOVERY_REQUIRED', message: { reason: 'runtime review registry declaration was incomplete' } }), '{}');
  const insertLegacy = db.prepare(`INSERT INTO prompts (
    id, project, content, metadata, status, prompt_number, authoritative_prompt_number, root_queue_row_id
  ) VALUES (?, 'orbit', ?, ?, 'retrying', ?, ?, ?)`);
  insertLegacy.run(11315, '[Orbit] Prompt #6850 — retry', JSON.stringify({
    retryFence: { state: 'failed', diagnostic: { code: 'SUPERSEDE_RECOVERY_REQUIRED', message: '[object Object]', dispositionOperationId: 'e7f5cd18' } },
  }), '6850', '6850', 11315);
  insertLegacy.run(11316, '[Orbit] Prompt #6851 — retry', JSON.stringify({
    retryFence: { state: 'failed', diagnostic: { code: 'PREDECESSOR_FENCE_EXCEPTION', message: { error: { code: 'POOL_RECOVERY_FAILED', message: 'owned worktree could not be recovered' } } } },
  }), '6851', '6851', 11316);

  const sweep = settleLegacyRetryFencesWithDb(db, {
    settleRow(row, settlement) {
      db.prepare(`UPDATE prompts
        SET status = 'failed', error = ?, terminal_reason = ?, launch_state = 'terminal'
        WHERE id = ?`)
        .run(settlement.message, JSON.stringify(settlement.terminalReason), row.id);
      return { changed: true };
    },
  });
  assert.deepEqual(sweep.rowIds, [11315, 11316]);
  for (const id of [11315, 11316]) {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const metadata = JSON.parse(row.metadata);
    assert.equal(row.status, 'failed');
    assert.equal(metadata.retryFence, undefined);
    assert.equal(row.error.includes('[object Object]'), false);
    assert.match(row.error, /^Automatic retry could not be created: .+\. Re-queue to try again\.$/);
    const retried = createRetrySuccessorWithDb(db, id, { project: 'orbit' });
    assert.equal(retried.ok, true);
    assert.equal(JSON.parse(retried.successor.metadata).retryFence, undefined);
    db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(retried.newId);
  }
  db.close();
});

test('registration failure awaits termination of the exact spawned PTY tree before unwinding', async () => {
  const child = { pid: 6802, marker: 'exact-child-handle' };
  const activeCodeProcesses = new Map([['session-6802', { pid: child.pid, _child: child }]]);
  const events = [];
  let releaseTermination;
  const termination = new Promise(resolve => { releaseTermination = resolve; });
  const cleanup = terminateSpawnedTreeBeforeUnwind({
    child,
    sessionId: 'session-6802',
    activeCodeProcesses,
    label: 'prompt #6802 process-registration-failure',
    killProcessTreeAndWait: async (pid, exactChild, label) => {
      events.push({ kind: 'tree-start', pid, exactChild, label });
      await termination;
      events.push({ kind: 'tree-finished' });
      return true;
    },
    killProcessTree() { throw new Error('the awaited authority must be preferred'); },
    killSpawnOrphan() { events.push({ kind: 'fallback' }); },
  });

  await Promise.resolve();
  assert.equal(activeCodeProcesses.has('session-6802'), true, 'registration ownership remains until tree termination finishes');
  assert.equal(events[0].pid, child.pid);
  assert.equal(events[0].exactChild, child);
  releaseTermination();
  assert.equal(await cleanup, true);
  assert.equal(activeCodeProcesses.has('session-6802'), false);
  assert.deepEqual(events.map(event => event.kind), ['tree-start', 'tree-finished']);
});
