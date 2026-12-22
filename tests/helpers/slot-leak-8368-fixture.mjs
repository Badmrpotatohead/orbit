// #8368 shared fixture for the slot-leak suites. Split out of
// tests/slot-leak-8368.stress.test.mjs so the ten-round stress case can run as
// its own file: together the file measured 205s on an idle PC on 2026-11-03
// (stress case 65-142s alone), against the runner's 240s per-file limit, and
// timed out in the 2.163.71 Windows release-test gate.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './sqlite.mjs';
import { registerManagedWorktreeLocation } from '../../src/managed-worktree-locations.js';
import * as iso from '../../src/worktree-run-isolation.js';
import { ensureLaunchAttemptSchema } from '../../src/launch-attempt-settlement.js';
import { POOL_OWNER_MARKER } from '../../src/pool-owner-file-contract.js';
import { PROCESS_IDENTITY_RESULTS as ID, processStartIdentity } from '../../src/process-identity-authority.js';
import { DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS } from '../../src/instrumented-child-process.js';

export const DEAD_PID = 2_147_483_000;
export const clearProcesses = async () => ({ processes: [], diagnostics: [] });
export const clearServices = async () => ({ services: [], diagnostics: [] });

export function gitResult(cwd, args, options = {}) {
  const child = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
    input: options.input,
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1', ...(options.env || {}) },
  });
  return { ok: child.status === 0, status: child.status,
    stdout: options.trimOutput === false ? String(child.stdout || '') : String(child.stdout || '').trim(),
    stderr: String(child.stderr || child.error?.message || '') };
}
export const runGit = async (...args) => gitResult(...args);
export function git(cwd, args) {
  const result = gitResult(cwd, args);
  assert.equal(result.ok, true, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

export function fixture(t, { slots = 1, canarySlots = Math.max(slots, 2) } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-slot-leak-8368-'));
  const projectRoot = join(directory, 'project');
  mkdirSync(projectRoot);
  git(projectRoot, ['init', '-b', 'master']);
  git(projectRoot, ['config', 'user.name', 'Orbit Test']);
  git(projectRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(projectRoot, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(projectRoot, '.gitignore'), 'node_modules/\n.orbit/\n.worktrees/\n');
  writeFileSync(join(projectRoot, 'source.txt'), 'original\n');
  writeFileSync(join(projectRoot, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(projectRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(projectRoot, 'provision.mjs'), "import {mkdirSync,writeFileSync} from 'node:fs';mkdirSync('node_modules',{recursive:true});writeFileSync('node_modules/pkg','packages');");
  git(projectRoot, ['add', '.']);
  git(projectRoot, ['commit', '-m', 'baseline']);
  const baselineCommit = git(projectRoot, ['rev-parse', 'HEAD']);
  const registration = registerManagedWorktreeLocation(projectRoot, { projectId: `slot-leak-8368-${Math.random().toString(16).slice(2)}`, externalRoot: join(directory, 'copies') });
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    launch_attempt_id TEXT, sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    prompt_number TEXT, content TEXT, created_at TEXT, owner_pid INTEGER, entry_type TEXT,
    retry_of_queue_id INTEGER, claimed_by TEXT, error TEXT, stderr TEXT, terminal_reason TEXT,
    integrated_commit_hash TEXT)`);
  iso.ensureRunLifecycleSchema(db);
  ensureLaunchAttemptSchema(db);
  const worktreeConfig = { isolation: 'required', dependencyMode: 'pool', canarySlots,
    nativeRuntime: 'node', nativeModules: [], provision: { command: process.execPath, args: ['provision.mjs'] } };
  const slug = 'fixture';
  const f = { db, directory, projectRoot, baselineCommit, registration, worktreeConfig, slug };
  f.projectEntry = { path: projectRoot, settings: { worktree: worktreeConfig } };
  f.slotPath = slotId => join(registration.root, 'dependency-pool', `slot-${slotId}`);
  f.row = slotId => db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slug, slotId);
  f.prompt = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  f.lifecycle = id => db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(id);
  f.addRow = (id, status, extra = {}) => db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id,
      prompt_number, retry_of_queue_id, owner_pid) VALUES (?, ?, ?, '{}', ?, ?, ?, ?)`)
    .run(id, slug, status, extra.launchAttemptId ?? null, String(id), extra.retryOf ?? null, extra.ownerPid ?? null);
  f.ownership = (queueRowId, runToken, launchAttemptId, slotId = 1) => ({
    slug, queueRowId, runToken, launchAttemptId, promptNumber: String(queueRowId),
    canonicalRef: 'refs/heads/master', baselineCommit, runBranch: `run/q${queueRowId}`,
    worktreePath: f.slotPath(slotId), slotId, claimedAt: new Date(0).toISOString(),
  });
  f.lifecycleRow = (ownership, state, ownerPid = null) => db.prepare(`INSERT OR REPLACE INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z')`)
    .run(ownership.queueRowId, slug, state, JSON.stringify(ownership), ownerPid);
  // Attempts start `claimed` and move only through the legal transitions the
  // schema's triggers enforce (claimed -> settling -> final).
  f.settle = (queueRowId, launchAttemptId, state, payload = {}) => {
    db.prepare(`UPDATE prompt_launch_attempts SET state = 'settling', application_payload = ?
      WHERE queue_row_id = ? AND launch_attempt_id = ?`).run(JSON.stringify(payload), queueRowId, launchAttemptId);
    db.prepare(`UPDATE prompt_launch_attempts SET state = ?, intended_outcome = ?, outcome_recorded_at = ?,
        row_application_state = 'applied', row_applied_at = ?
      WHERE queue_row_id = ? AND launch_attempt_id = ?`)
      .run(state, state, '2026-10-23T00:00:01.000Z', '2026-10-23T00:00:01.000Z', queueRowId, launchAttemptId);
  };
  f.attempt = (queueRowId, launchAttemptId, state, payload = {}, extra = {}) => {
    db.prepare(`INSERT INTO prompt_launch_attempts
        (queue_row_id, launch_attempt_id, state, owner_boot_id, application_payload, failure_stage, claimed_at, last_transition_at)
        VALUES (?, ?, 'claimed', 'boot-fixture', ?, ?, '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z')`)
      .run(queueRowId, launchAttemptId, JSON.stringify(payload), extra.failureStage ?? null);
    if (state !== 'claimed') f.settle(queueRowId, launchAttemptId, state, payload);
  };
  // A provisioned, registered slot with dependencies and ignored scratch.
  f.buildSlot = (slotId, { state = 'available', owner = null, ownerPid = null, marker = null, scratch = true } = {}) => {
    const path = f.slotPath(slotId);
    git(projectRoot, ['worktree', 'add', '--detach', path, baselineCommit]);
    mkdirSync(join(path, 'node_modules'), { recursive: true });
    writeFileSync(join(path, 'node_modules', 'pkg'), 'packages');
    if (scratch) {
      mkdirSync(join(path, '.orbit', 'tmp'), { recursive: true });
      writeFileSync(join(path, '.orbit', 'tmp', 'scratch.txt'), 'disposable\n');
    }
    if (marker) writeFileSync(join(path, POOL_OWNER_MARKER), `${JSON.stringify({ schemaVersion: 1, ...marker }, null, 2)}\n`);
    db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, owner_queue_row_id,
        owner_run_token, owner_pid, owner_process_started_at, dependency_fingerprint, dependency_source_fingerprint,
        native_verification_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture', 'fixture')`)
      .run(slug, slotId, path, state, owner?.queueRowId ?? null, owner?.runToken ?? null, ownerPid,
        ownerPid === process.pid ? processStartIdentity() : null,
        iso.dependencyTreeFingerprint(path), iso.dependencySourceFingerprintAtCommit(projectRoot, baselineCommit, gitResult),
        JSON.stringify({ ok: true }));
    return path;
  };
  f.emptySlot = (slotId, state, extra = {}) => db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path,
      state, owner_queue_row_id, owner_run_token, repair_token, repair_owner_pid, repair_started_at, repair_expires_at,
      created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture', 'fixture')`)
    .run(slug, slotId, f.slotPath(slotId), state, extra.owner ?? null, extra.ownerRunToken ?? null,
      extra.repairToken ?? null, extra.repairOwnerPid ?? null, extra.repairToken ? new Date().toISOString() : null,
      extra.repairToken ? new Date(Date.now() + 3_600_000).toISOString() : null);
  t.after(() => {
    db.close();
    assert.equal(resolve(directory).startsWith(resolve(tmpdir())), true);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return f;
}

// The previous holder, q12995 in the live case: completed, its exact attempt
// settled, its lifecycle cleaned — but its marker and scratch stayed in the slot.
export function finishedPreviousHolder(f, { id = 101, slotId = 1 } = {}) {
  const ownership = f.ownership(id, `run-prev-${id}`, `attempt-prev-${id}`, slotId);
  f.addRow(id, 'completed', { launchAttemptId: ownership.launchAttemptId });
  f.attempt(id, ownership.launchAttemptId, 'launch_succeeded', { pid: DEAD_PID });
  f.lifecycleRow(ownership, 'cleaned');
  return { queueRowId: id, runToken: ownership.runToken, launchAttemptId: ownership.launchAttemptId,
    ownerRole: 'provisioner', slotId, ownerPid: DEAD_PID, ownerProcessStartedAt: `${DEAD_PID}:2026-10-21T16:01:36.749Z` };
}

export const provisionRunWorktree = (f, ownership) => iso.provisionRunWorktreeAsync({
  db: f.db, projectSlug: f.slug, projectRoot: f.projectRoot, ownership, worktreeConfig: f.worktreeConfig,
  runGit, verifyNative: async () => ({ ok: true }), fingerprint: async path => iso.dependencyTreeFingerprint(path),
  detectWorktreeProcesses: clearProcesses, log: () => {},
});

export const cleanupArgs = (f, queueRowId, extra = {}) => ({
  db: f.db, projectRoot: f.projectRoot, queueRowId, runGit, verifyOwner: async () => ID.DEAD,
  detectPersistentServices: clearServices, detectWorktreeProcesses: clearProcesses,
  schedule: () => {}, log: () => {}, ...extra,
});

export function assertReleased(f, slotId, label) {
  const slot = f.row(slotId);
  assert.ok(['available', 'reclaimed'].includes(slot.state), `${label}: ${slot.state} ${slot.last_error || ''}`);
  assert.equal(slot.owner_queue_row_id, null, label);
  assert.equal(slot.owner_run_token, null, label);
  return slot;
}