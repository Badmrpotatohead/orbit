import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  const require = createRequire(import.meta.url);
  DatabaseSync = require('better-sqlite3');
}

import { plainWorktreeFallbackContext } from '../src/isolated-fallback-contract.js';
import {
  claimPoolSlotRepair,
  dependencyDirtyEvidence,
  ensureRunLifecycleSchema,
  provisionRunDependencies,
  provisionRunDependenciesAsync,
  setPoolSlotState,
} from '../src/worktree-run-isolation.js';
import {
  approveQueueRow,
  computeApprovalSubjectHash,
  evaluateClaimDispatchApproval,
  resolveDispatchApproval,
} from '../src/dispatch-approval-authority.js';

function temporaryDirectory(label) {
  const path = join(tmpdir(), `${label}-${randomUUID()}`);
  mkdirSync(path, { recursive: true });
  return path;
}

function approvalDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, content TEXT NOT NULL,
      status TEXT NOT NULL, expected_outcome TEXT DEFAULT 'commit', model TEXT,
      runner TEXT, coordinator_id TEXT, coordinator_answer TEXT, metadata TEXT,
      prompt_number TEXT, authoritative_prompt_number TEXT, updated_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, next_recheck_at TEXT, error TEXT,
      approval_receipt_id TEXT, approval_subject_hash TEXT,
      approval_policy_version INTEGER DEFAULT 1, approval_requirement TEXT
    );
    CREATE TABLE queue_approval_receipts (
      id TEXT PRIMARY KEY, queue_row_id INTEGER, prompt_number TEXT, project_id TEXT,
      approval_subject_hash TEXT, event_type TEXT, actor TEXT, surface TEXT,
      node_identity TEXT, approved_at TEXT, parent_receipt_id TEXT,
      coordinator_lineage TEXT, policy_setting_key TEXT, policy_setting_value TEXT
    );
    CREATE TABLE queue_dispatch_approval_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER, project TEXT,
      event TEXT, reason TEXT, actor TEXT, source TEXT, detail TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

function insertPrompt(db, { id = 1, status = 'pending_approval', model = 'gpt-5.6-sol', metadata = {} } = {}) {
  db.prepare(`INSERT INTO prompts (id, project, content, status, model, metadata, prompt_number)
    VALUES (?, 'orbit', '[Orbit] Prompt #6539 — recovery fixture\ncomplexity: high\n\nDo the work.', ?, ?, ?, '6539')`)
    .run(id, status, model, JSON.stringify(metadata));
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

test('pool fallback hydrates a private isolated worktree before native verification', async () => {
  const root = temporaryDirectory('orbit-6539-fallback');
  const canonical = join(root, 'canonical');
  const isolated = join(root, 'isolated');
  mkdirSync(canonical, { recursive: true });
  mkdirSync(isolated, { recursive: true });
  const source = {
    enabled: true,
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
    worktreeConfig: {
      isolation: 'required',
      dependencyMode: 'pool',
      provision: { command: 'fixture-provision', args: ['--locked'], timeoutMs: 1000 },
      prepare: { command: 'fixture-prepare', args: [], timeoutMs: 1000 },
      nativeRuntime: 'electron',
      nativeModules: [{ name: 'better-sqlite3', version: '12.2.0' }],
    },
  };
  const fallback = plainWorktreeFallbackContext(source, 'dependency-dirty', 'pool-slot-assignment');
  assert.equal(fallback.worktreeConfig.dependencyMode, 'install');
  assert.equal(fallback.worktreeConfig.fallbackMode, 'isolated-install');
  const calls = [];
  const execFileImpl = (command, args, options, callback) => {
    calls.push({ command, cwd: options.cwd });
    if (command === 'fixture-provision') {
      mkdirSync(join(options.cwd, 'node_modules', 'electron', 'dist'), { recursive: true });
      writeFileSync(join(options.cwd, 'node_modules', 'electron', 'path.txt'), 'dist/electron\n');
    }
    callback(null, '', '');
  };
  const result = await provisionRunDependenciesAsync({
    projectRoot: canonical,
    worktreePath: isolated,
    worktreeConfig: fallback.worktreeConfig,
    execFileImpl,
    verifyNative: async ({ worktreePath }) => {
      calls.push({ command: 'verify-native', cwd: worktreePath });
      assert.equal(readFileSync(join(worktreePath, 'node_modules', 'electron', 'path.txt'), 'utf8').trim(), 'dist/electron');
      return { ok: true, electronPathTxt: true, executable: true, lockedVersions: true, nativeModules: ['better-sqlite3'] };
    },
  });
  assert.deepEqual(calls.map(call => call.command), ['fixture-provision', 'fixture-prepare', 'verify-native']);
  assert.ok(calls.every(call => resolve(call.cwd) === resolve(isolated)));
  assert.equal(result.metadata.canonicalDependencyTreeUsed, false);
  assert.equal(result.metadata.dependencyNativeVerified, true);
  assert.throws(() => readFileSync(join(canonical, 'node_modules', 'electron', 'path.txt'), 'utf8'));
  assert.equal(source.worktreeConfig.dependencyMode, 'pool');
  rmSync(root, { recursive: true, force: true });
});

test('pool fallback is unavailable without a typed isolated provision command', () => {
  assert.equal(plainWorktreeFallbackContext({
    enabled: true,
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
    worktreeConfig: { dependencyMode: 'pool', nativeModules: [{ name: 'node-pty' }] },
  }, 'pool repair active', 'pool-warmup'), null);
});

test('native verification is fenced until none-mode dependencies have hydration evidence', () => {
  const root = temporaryDirectory('orbit-6539-none-guard');
  let verified = false;
  assert.throws(() => provisionRunDependencies({
    projectRoot: root,
    worktreePath: root,
    worktreeConfig: { dependencyMode: 'none', nativeModules: [{ name: 'node-pty' }] },
    verifyNative: () => { verified = true; return { ok: true }; },
  }), error => error.code === 'NATIVE_VERIFICATION_BEFORE_HYDRATION');
  assert.equal(verified, false);
  rmSync(root, { recursive: true, force: true });
});

test('one repair generation owns a pool slot and stale workers cannot corrupt either race direction', () => {
  const db = new DatabaseSync(':memory:');
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('orbit', 2, '/fixture/slot-2', 'rebuilding', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  const first = claimPoolSlotRepair(db, {
    slug: 'orbit', slotId: 2, expectedStates: ['rebuilding'], targetState: 'rebuilding', now: new Date('2026-08-21T12:00:00Z'),
  });
  assert.equal(first.ok, true);
  const coalesced = claimPoolSlotRepair(db, {
    slug: 'orbit', slotId: 2, expectedStates: ['rebuilding'], targetState: 'provisioning', now: new Date('2026-08-21T12:01:00Z'),
  });
  assert.equal(coalesced.coalesced, true);
  db.prepare(`UPDATE worktree_dependency_pool SET repair_expires_at = '2026-08-21T11:59:00Z' WHERE slug = 'orbit' AND slot_id = 2`).run();
  const second = claimPoolSlotRepair(db, {
    slug: 'orbit', slotId: 2, expectedStates: ['rebuilding'], targetState: 'rebuilding', now: new Date('2026-08-21T12:02:00Z'),
  });
  assert.equal(second.ok, true);
  assert.equal(second.generation, first.generation + 1);
  for (const target of ['native_verified', 'preparing']) {
    assert.throws(() => setPoolSlotState(db, 'orbit', 2, target, {
      expectedState: 'rebuilding', repairGeneration: first.generation, repairToken: first.token,
    }), error => error.code === 'POOL_REPAIR_SUPERSEDED');
    const live = db.prepare(`SELECT state, repair_generation, repair_token FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 2`).get();
    assert.equal(live.state, 'rebuilding');
    assert.equal(live.repair_generation, second.generation);
    assert.equal(live.repair_token, second.token);
  }
  db.close();
});

test('dependency-dirty diagnostics are bounded and identify the changed component and owner', () => {
  const evidence = dependencyDirtyEvidence({
    dependency_fingerprint: 'stored-fingerprint',
    owner_queue_row_id: 761,
    state: 'owned',
    repair_generation: 4,
  }, 'observed-fingerprint', {
    nativeRuntime: 'electron',
    nativeModules: [
      { name: 'better-sqlite3', version: '12.2.0', artifactIdentity: 'abi-130' },
      ...Array.from({ length: 100 }, (_, index) => ({ name: `module-${index}`, version: '1.0.0' })),
    ],
  }, { queueRowId: 761 });
  assert.equal(evidence.storedFingerprint, 'stored-fingerprint');
  assert.equal(evidence.observedFingerprint, 'observed-fingerprint');
  assert.equal(evidence.changedComponent, 'dependency-tree');
  assert.equal(evidence.previousOwningRow, 761);
  assert.equal(evidence.slotState, 'owned');
  assert.equal(evidence.repairGeneration, 4);
  assert.equal(evidence.lockedDependencies[0].lockedVersion, '12.2.0');
  assert.equal(evidence.lockedDependencies[0].artifactIdentity, 'abi-130');
  assert.equal(evidence.lockedDependencies.length, 32);
});

test('infrastructure metadata does not stale approval and routing is settled before approval', () => {
  const db = approvalDb();
  insertPrompt(db);
  const approved = approveQueueRow(db, { rowId: 1, actor: 'operator', surface: 'dashboard' });
  assert.equal(approved.ok, true, approved.error);
  const before = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  const metadata = JSON.parse(before.metadata);
  assert.equal(metadata.resolvedModel, 'gpt-5.6-sol');
  assert.equal(metadata.resolvedRunner, 'codex');
  assert.equal(metadata.executionMode, 'standard');
  assert.equal(metadata.approvalSubject.runner, 'codex');
  Object.assign(metadata, {
    launchRunner: 'different-infrastructure-label',
    worktreePath: '/tmp/new-run-tree',
    poolSlot: 2,
    retryTimestamp: '2026-08-21T12:00:00Z',
    launchPreparation: { attempt: 2 },
  });
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = 1').run(JSON.stringify(metadata));
  const after = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  assert.equal(computeApprovalSubjectHash(after), before.approval_subject_hash);
  assert.equal(resolveDispatchApproval(after, { db }).authority, 'human_approved');
  db.close();
});

test('a genuine post-approval runner change creates one actionable approval decision', () => {
  const db = approvalDb();
  insertPrompt(db);
  assert.equal(approveQueueRow(db, { rowId: 1, actor: 'operator', surface: 'dashboard' }).ok, true);
  const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  const metadata = JSON.parse(row.metadata);
  metadata.resolvedRunner = 'grok';
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = 1').run(JSON.stringify(metadata));
  const decision = evaluateClaimDispatchApproval(db, db.prepare('SELECT * FROM prompts WHERE id = 1').get(), { source: 'fixture' });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'approval-change-requires-approval');
  const held = db.prepare('SELECT status, metadata FROM prompts WHERE id = 1').get();
  assert.equal(held.status, 'pending_approval');
  const needsYou = JSON.parse(held.metadata).needsYou;
  assert.equal(needsYou.actionLabel, 'Approve & run');
  assert.deepEqual(needsYou.changedFields, ['runner']);
  evaluateClaimDispatchApproval(db, db.prepare('SELECT * FROM prompts WHERE id = 1').get(), { source: 'fixture-repeat' });
  const decisions = db.prepare(`SELECT COUNT(*) AS count FROM queue_dispatch_approval_audit WHERE queue_row_id = 1 AND event = 'approval-change-actionable'`).get();
  assert.equal(decisions.count, 1);
  db.close();
});

test('legacy late default-runner resolution reconciles without reapproval', () => {
  const db = approvalDb();
  let row = insertPrompt(db, { status: 'pending', metadata: { resolvedModel: 'gpt-5.6-sol' } });
  const oldHash = computeApprovalSubjectHash(row);
  db.prepare(`INSERT INTO queue_approval_receipts
    (id, queue_row_id, project_id, approval_subject_hash, event_type, actor, surface, approved_at)
    VALUES ('legacy-receipt', 1, 'orbit', ?, 'approved', 'operator', 'dashboard', CURRENT_TIMESTAMP)`).run(oldHash);
  db.prepare(`UPDATE prompts SET approval_receipt_id = 'legacy-receipt', approval_subject_hash = ? WHERE id = 1`).run(oldHash);
  const metadata = JSON.parse(row.metadata);
  metadata.resolvedRunner = 'codex';
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = 1').run(JSON.stringify(metadata));
  row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  const result = evaluateClaimDispatchApproval(db, row, { source: 'startup-reconcile' });
  assert.equal(result.allowed, true);
  assert.equal(result.resolution.reason, 'legacy-late-runner-reconciled');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
  db.close();
});

test('launch recovery wiring preserves same-row bounded retry and atomic double-launch fences', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(queueSource, /SET status = 'retrying'[\s\S]*?next_recheck_at = \?/);
  assert.match(queueSource, /NOT EXISTS \([\s\S]*?FROM prompt_launch_attempts[\s\S]*?state IN \('claimed', 'settling'\)/);
  assert.match(queueSource, /launch_attempt_id = \?/);
  assert.match(spawnSource, /_isoRecordRowProvisioningFailure[\s\S]*?queueReleaseLaunchClaim\(row\.id,[\s\S]*?status: 'retrying'[\s\S]*?nextRecheckAt/);
  assert.match(spawnSource, /queueMergeMetadata\(row\.id, dependencyProvisioning\.metadata\)/);
  assert.match(spawnSource, /dependencyMode: 'install'/);
});
