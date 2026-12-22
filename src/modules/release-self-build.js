import { execFile } from '../managed-child-process.js';
import { execFileSync, spawnSync } from '../instrumented-child-process.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isPidAlive } from '../pid-utils.js';
import { SELF_BUILD_PHASE_VALUES } from '../self-build-schema.js';
import { dependencyBootstrapIsVerified } from './native-dependency-bootstrap.js';
import { canonicalJson, freezeArtifactRequest } from './artifact-staging.js';
import { inspectWindowsProcess, getWindowsDescendants } from '../windows-process-inspector-dispatch.js';
import { withoutAsar } from '../no-asar-fs.js';
import { execGitInWorker } from '../git-executor.js';
import { removeOwnedWorktree } from '../worktree-removal-authority.js';

export const RELEASE_BUILD_CAPABILITY = 'orbit-release-build';
export const DEFAULT_BUILD_TIMEOUT_MS = 90 * 60 * 1000;
export const SELF_BUILD_TIMEOUT_OUTCOME = Object.freeze({
  phase: 'failed',
  terminalFailureReason: 'timeout',
});
export const SELF_BUILD_PHASES = SELF_BUILD_PHASE_VALUES;

export const SELF_BUILD_TRANSITIONS = Object.freeze({
  requested: Object.freeze(['locked', 'cancelling', 'cancelled', 'failed']),
  locked: Object.freeze(['pinned', 'cancelling', 'failed', 'interrupted']),
  pinned: Object.freeze(['worktree_created', 'cancelling', 'failed', 'interrupted']),
  worktree_created: Object.freeze(['dependencies_ready', 'cancelling', 'failed', 'interrupted']),
  dependencies_ready: Object.freeze(['building', 'cancelling', 'failed', 'interrupted']),
  building: Object.freeze(['artifact_staging', 'cancelling', 'failed', 'interrupted']),
  artifact_staging: Object.freeze(['verifying', 'cancelling', 'failed', 'interrupted']),
  verifying: Object.freeze(['verified', 'cancelling', 'failed', 'interrupted']),
  cancelling: Object.freeze(['cancelled', 'cancellation_unconfirmed', 'interrupted']),
  verified: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
  cancellation_unconfirmed: Object.freeze([]),
  interrupted: Object.freeze([]),
});

const LEGAL_TRANSITIONS = Object.freeze(Object.fromEntries(
  Object.entries(SELF_BUILD_TRANSITIONS).map(([phase, transitions]) => [phase, new Set(transitions)]),
));

export const SELF_BUILD_RECONCILIATION_TERMINAL_PHASES = Object.freeze([
  // `verified` is the Phase 2 boundary. Phase 3 may add publish transitions,
  // but Phase 2A startup reconciliation must leave it untouched.
  'verified',
  'failed',
  'cancelled',
  // Termination was attempted, but the process tree's death was not proven.
  // This is deliberately distinct from confirmed cancellation and from a
  // system interruption where clean termination was not established.
  'cancellation_unconfirmed',
  'interrupted',
]);

const PHASE_TIMESTAMP_COLUMNS = Object.freeze({
  locked: 'locked_at',
  pinned: 'pinned_at',
  worktree_created: 'worktree_created_at',
  dependencies_ready: 'dependencies_ready_at',
  building: 'started_at',
  failed: 'failed_at',
  cancelled: 'cancelled_at',
  interrupted: 'interrupted_at',
  verified: 'verified_at',
  cancelling: 'cancellation_requested_at',
});

const MUTABLE_COLUMNS = new Set([
  'pinned_commit',
  'worktree_path',
  'process_pid',
  'process_started_at',
  'process_identity',
  'process_group_or_job_id',
  'terminal_failure_reason',
  'dependency_bootstrap_evidence',
  'artifact_root',
  'artifact_manifest_json',
  'verification_report_json',
  'staged_at',
  'verified_at',
  'cancellation_requested_at',
  'cancellation_confirmed_at',
  'finished_at',
]);

function nowIso() {
  return new Date().toISOString();
}

function isolatedGitEnvironment() {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) delete env[key];
  return env;
}

function normalizeTargetPlatform(targetConfig = {}) {
  const value = String(targetConfig.platform || '').trim().toLowerCase();
  if (value === 'win' || value === 'win32' || value === 'windows') return 'win32';
  if (value === 'mac' || value === 'macos' || value === 'darwin') return 'darwin';
  return null;
}

export function validateSelfBuildHostTarget({ target, targetConfig } = {}) {
  const hostPlatform = process.platform;
  if (hostPlatform !== 'win32' && hostPlatform !== 'darwin') {
    return { ok: false, hostPlatform, error: `Orbit self-builds are not supported on host platform ${hostPlatform}.` };
  }
  const targetPlatform = normalizeTargetPlatform(targetConfig);
  if (!targetPlatform || targetPlatform !== hostPlatform) {
    return {
      ok: false,
      hostPlatform,
      error: `Release target ${String(target || '').trim() || 'unknown'} does not match host platform ${hostPlatform}.`,
    };
  }
  return { ok: true, hostPlatform };
}

export function getReleaseHostIdentity() {
  return `${hostname().trim().toLowerCase() || 'unknown-host'}:${process.platform}`;
}

export function getReleaseLockKey(hostIdentity = getReleaseHostIdentity()) {
  return `${hostIdentity}:${RELEASE_BUILD_CAPABILITY}`;
}

export function createSelfBuildRequest({
  db,
  legacyBuildId,
  project = 'orbit',
  target,
  sourceRef = 'HEAD',
  hostPlatform = process.platform,
  hostIdentity = getReleaseHostIdentity(),
  buildId = randomUUID(),
  pinnedCommit,
  artifactSpec,
} = {}) {
  if (!db) throw new Error('A database is required to create a self-build record.');
  const createdAt = nowIso();
  const artifactRequest = freezeArtifactRequest({
    artifactSpec,
    requestedTarget: target,
    pinnedCommit,
    frozenAt: createdAt,
  });
  db.prepare(`
    INSERT INTO self_builds
      (build_id, legacy_build_id, project, phase, source_ref, pinned_commit,
       host_platform, host_identity, requested_target, worktree_path,
       process_pid, process_started_at, process_identity, process_group_or_job_id,
       created_at, locked_at, pinned_at, worktree_created_at, dependencies_ready_at,
       started_at, finished_at, failed_at, cancelled_at, interrupted_at,
       terminal_failure_reason, artifact_request_json, artifact_spec_json)
    VALUES
      (@build_id, @legacy_build_id, @project, 'requested', @source_ref, @pinned_commit,
       @host_platform, @host_identity, @requested_target, NULL,
       NULL, NULL, NULL, NULL,
       @created_at, NULL, NULL, NULL, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, @artifact_request_json, @artifact_spec_json)
  `).run({
    build_id: buildId,
    legacy_build_id: legacyBuildId,
    project,
    source_ref: String(sourceRef || 'HEAD').trim() || 'HEAD',
    pinned_commit: artifactRequest.pinned_commit,
    host_platform: hostPlatform,
    host_identity: hostIdentity,
    requested_target: String(target || '').trim(),
    created_at: createdAt,
    artifact_request_json: canonicalJson(artifactRequest),
    artifact_spec_json: canonicalJson(artifactSpec),
  });
  return getSelfBuildRecord(buildId, { db });
}

export function getSelfBuildRecord(buildId, { db } = {}) {
  if (!db) throw new Error('A database is required to read a self-build record.');
  return db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(String(buildId || '')) || null;
}

// The target-declared spec is intentionally refreshable. The per-build
// artifact_request_json frozen by createSelfBuildRequest is never updated, and
// artifact staging reads only that immutable request.
export function updateSelfBuildArtifactSpec({ db, buildId, artifactSpec } = {}) {
  if (!db) throw new Error('A database is required to update a self-build artifact specification.');
  const result = db.prepare(`
    UPDATE self_builds
       SET artifact_spec_json = @artifact_spec_json
     WHERE build_id = @build_id
  `).run({
    build_id: String(buildId || ''),
    artifact_spec_json: canonicalJson(artifactSpec),
  });
  if (result.changes !== 1) throw new Error(`Self-build ${buildId} does not exist.`);
  return getSelfBuildRecord(buildId, { db });
}

export function transitionSelfBuild({ db, buildId, from, to, fields = {} } = {}) {
  if (!db) throw new Error('A database is required to transition a self-build record.');
  if (!LEGAL_TRANSITIONS[from]?.has(to)) throw new Error(`Illegal self-build phase transition: ${from} -> ${to}.`);
  if (to === 'dependencies_ready') {
    const row = getSelfBuildRecord(buildId, { db });
    let evidence = null;
    try { evidence = JSON.parse(row?.dependency_bootstrap_evidence || 'null'); } catch {}
    if (!dependencyBootstrapIsVerified(evidence)) {
      throw new Error(`Self-build ${buildId} cannot reach dependencies_ready until better-sqlite3, keytar, and node-pty are independently verified.`);
    }
  }
  const timestamp = nowIso();
  const updates = { phase: to };
  const phaseTimestamp = PHASE_TIMESTAMP_COLUMNS[to];
  if (phaseTimestamp) updates[phaseTimestamp] = timestamp;
  if (to === 'cancelled') updates.cancellation_confirmed_at = timestamp;
  for (const [key, value] of Object.entries(fields)) {
    if (!MUTABLE_COLUMNS.has(key)) throw new Error(`Unsupported self-build field update: ${key}.`);
    updates[key] = value;
  }
  if (to === 'failed' || to === 'cancelled' || to === 'cancellation_unconfirmed' || to === 'interrupted') {
    updates.finished_at = updates.finished_at || timestamp;
  }
  const assignments = Object.keys(updates).map(key => `${key} = @${key}`).join(', ');
  const result = db.prepare(`UPDATE self_builds SET ${assignments} WHERE build_id = @build_id AND phase = @from_phase`).run({
    build_id: String(buildId || ''),
    from_phase: from,
    ...updates,
  });
  if (result.changes !== 1) throw new Error(`Self-build ${buildId} was not in expected phase ${from}.`);
  return getSelfBuildRecord(buildId, { db });
}

export function setSelfBuildDependencyBootstrapEvidence({ db, buildId, evidence } = {}) {
  if (!db) throw new Error('A database is required to persist dependency bootstrap evidence.');
  const result = db.prepare(`
    UPDATE self_builds
    SET dependency_bootstrap_evidence = @evidence
    WHERE build_id = @build_id AND phase = 'worktree_created'
  `).run({
    build_id: String(buildId || ''),
    evidence: JSON.stringify(evidence || null),
  });
  if (result.changes !== 1) throw new Error(`Self-build ${buildId} is not awaiting dependency bootstrap.`);
  return getSelfBuildRecord(buildId, { db });
}

export function markSelfBuildCommandComplete({ db, buildId } = {}) {
  const result = db.prepare(`
    UPDATE self_builds
    SET finished_at = @finished_at
    WHERE build_id = @build_id AND phase = 'building' AND finished_at IS NULL
  `).run({ build_id: String(buildId || ''), finished_at: nowIso() });
  if (result.changes !== 1) throw new Error(`Self-build ${buildId} is not an unfinished building record.`);
  return getSelfBuildRecord(buildId, { db });
}

// Explicit verifying → verified event. Call only after the current verification
// contract has succeeded (optional verifyCommand, or none), never from staging.
export function markSelfBuildVerified({ db, buildId, report = null } = {}) {
  if (!db) throw new Error('A database is required to mark a self-build as verified.');
  const fields = {};
  if (report !== null && report !== undefined) {
    fields.verification_report_json = typeof report === 'string' ? report : canonicalJson(report);
  }
  return transitionSelfBuild({
    db,
    buildId,
    from: 'verifying',
    to: 'verified',
    fields,
  });
}

export function acquireReleaseBuildLock({ db, buildId, hostIdentity = getReleaseHostIdentity() } = {}) {
  if (!db) throw new Error('A database is required to acquire the release-build lock.');
  const lockKey = getReleaseLockKey(hostIdentity);
  try {
    db.prepare(`
      INSERT INTO release_build_locks
        (lock_key, host_identity, capability, owner_build_id, acquired_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(lockKey, hostIdentity, RELEASE_BUILD_CAPABILITY, String(buildId || ''), nowIso());
    return { ok: true, lockKey, hostIdentity, ownerBuildId: String(buildId || '') };
  } catch (err) {
    const owner = db.prepare('SELECT owner_build_id FROM release_build_locks WHERE lock_key = ?').get(lockKey);
    if (owner) {
      return {
        ok: false,
        lockKey,
        hostIdentity,
        ownerBuildId: owner.owner_build_id,
        error: `A release build is already active on host ${hostIdentity}.`,
      };
    }
    throw err;
  }
}

export function releaseReleaseBuildLock({ db, buildId, lockKey } = {}) {
  if (!db) throw new Error('A database is required to release the release-build lock.');
  const result = db.prepare('DELETE FROM release_build_locks WHERE lock_key = ? AND owner_build_id = ?')
    .run(String(lockKey || ''), String(buildId || ''));
  return { released: result.changes };
}

// Perf recovery lane F: resolvePinnedCommit/createReleaseWorktree/cleanupReleaseWorktree
// below are synchronous (execFileSync) and MUST stay that way ONLY for
// reconcileSelfBuildsOnStartup() at the bottom of this file, which runs once
// in the owning Orbit server's boot sequence before it accepts connections —
// genuinely startup-only, never on a GET route or a build-start
// path, and not worth threading async through the whole boot sequence for.
//
// Every other caller (request handlers, build-start, cross-node dispatch) MUST
// use the *Async variants further down, which route through the shared
// git-executor worker pool (src/git-executor.js) instead of blocking the
// event loop. Live capture tonight measured a dual PC+Mac build wedging the
// whole server on exactly these sync calls: GET /release/builds/:project
// blocked 13.0s on a sync `git rev-parse`, and POST /release/version/:project
// blocked 8.9s/9.2s on sync `git worktree add`/`worktree remove`/`worktree
// prune` (both the `-C <repo>` and `--git-dir` forms). There is deliberately
// NO sync fallback inside the async variants — a git-executor failure
// rejects, exactly like every other hot-path git call in this codebase.
export function resolvePinnedCommit(projectRoot, sourceRef = 'HEAD') {
  const ref = String(sourceRef || 'HEAD').trim() || 'HEAD';
  const pinnedCommit = String(execFileSync('git', ['-C', resolve(projectRoot), 'rev-parse', `${ref}^{commit}`], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: isolatedGitEnvironment(),
  })).trim();
  if (!/^[0-9a-f]{40}$/i.test(pinnedCommit)) throw new Error(`Git did not resolve ${ref} to a full commit SHA.`);
  return pinnedCommit.toLowerCase();
}

export function createReleaseWorktree({ projectRoot, buildId, pinnedCommit, releaseRoot = null } = {}) {
  const root = releaseRoot ? resolve(releaseRoot) : join(tmpdir(), 'orbit-release-builds');
  const buildRoot = join(root, String(buildId || ''));
  const worktreePath = join(buildRoot, 'worktree');
  mkdirSync(dirname(worktreePath), { recursive: true });
  if (existsSync(worktreePath)) throw new Error(`Release worktree path already exists: ${worktreePath}`);
  execFileSync('git', ['-C', resolve(projectRoot), 'worktree', 'add', '--detach', worktreePath, pinnedCommit], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    env: isolatedGitEnvironment(),
  });
  const actualHead = String(execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: isolatedGitEnvironment(),
  })).trim().toLowerCase();
  if (actualHead !== String(pinnedCommit || '').toLowerCase()) {
    throw new Error(`Release worktree HEAD ${actualHead} does not match pinned commit ${pinnedCommit}.`);
  }
  return { buildRoot, worktreePath, actualHead };
}

// Release worktrees go through the removal authority (#8045): it sweeps the
// contents with the asar shim off (a build's dist/.../app.asar is otherwise
// held open by Electron's fs) and never follows a junction, which a bare
// `git worktree remove --force` does. The build root delete and prune below
// stay as the final pass. Builds install their own dependencies.
function releaseRemovalRequest({ commonDir, resolvedWorktree, runGit }) {
  const projectRoot = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir;
  return {
    projectRoot,
    worktreePath: resolvedWorktree,
    force: true,
    ownership: { rowActive: false, rowState: 'release-build-cleanup', ownerPid: null, ownerProcessStartedAt: null, worktreePath: resolvedWorktree },
    runGit,
    dependencyModeEffective: 'install',
  };
}

export function cleanupReleaseWorktree({ worktreePath, buildRoot = null } = {}) {
  const resolvedWorktree = resolve(String(worktreePath || '').trim());
  const resolvedBuildRoot = resolve(buildRoot || dirname(resolvedWorktree));
  if (!String(worktreePath || '').trim()
      || dirname(resolvedWorktree) !== resolvedBuildRoot
      || basename(resolvedWorktree).toLowerCase() !== 'worktree'
      || resolvedWorktree === resolvedBuildRoot) {
    return { ok: false, cleaned: false, error: 'Release worktree cleanup refused an invalid owned path.' };
  }

  const errors = [];
  let commonDir = null;
  if (existsSync(resolvedWorktree)) {
    try {
      const rawCommonDir = String(execFileSync('git', ['-C', resolvedWorktree, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf8', windowsHide: true, timeout: 30_000, env: isolatedGitEnvironment(),
      })).trim();
      commonDir = resolve(resolvedWorktree, rawCommonDir);
    } catch (error) {
      errors.push(`common-dir:${error?.message || error}`);
    }
    if (commonDir) {
      const runGit = (cwd, argv, { timeout = 60_000 } = {}) => {
        try {
          const stdout = execFileSync('git', ['--git-dir', commonDir, ...argv], {
            cwd, encoding: 'utf8', windowsHide: true, timeout, env: isolatedGitEnvironment(),
          });
          return { ok: true, status: 0, stdout: String(stdout || ''), stderr: '' };
        } catch (error) {
          return { ok: false, status: error?.status ?? 1, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || error?.message || error) };
        }
      };
      const removed = removeOwnedWorktree(releaseRemovalRequest({ commonDir, resolvedWorktree, runGit }));
      if (!removed.ok) errors.push(`worktree-remove:${removed.error || removed.reason}`);
    }
  }

  try { withoutAsar(() => rmSync(resolvedBuildRoot, { recursive: true, force: true })); } catch (error) {
    errors.push(`filesystem-remove:${error?.message || error}`);
  }
  if (commonDir) {
    try {
      execFileSync('git', ['--git-dir', commonDir, 'worktree', 'prune'], {
        encoding: 'utf8', windowsHide: true, timeout: 30_000, env: isolatedGitEnvironment(),
      });
    } catch (error) {
      errors.push(`worktree-prune:${error?.message || error}`);
    }
  }
  const cleaned = !existsSync(resolvedBuildRoot);
  const ok = cleaned && errors.length === 0;
  return {
    ok,
    cleaned,
    error: ok ? null : (errors.join('; ') || 'Owned release worktree remains.'),
    diagnostics: errors,
  };
}

// --- Async variants (request-path / build-start; see banner above) --------

export async function resolvePinnedCommitAsync(projectRoot, sourceRef = 'HEAD') {
  const ref = String(sourceRef || 'HEAD').trim() || 'HEAD';
  const { stdout } = await execGitInWorker(resolve(projectRoot), ['rev-parse', `${ref}^{commit}`], {
    label: 'release-self-build:resolve-pinned-commit',
    env: isolatedGitEnvironment(),
    timeout: 30_000,
  });
  const pinnedCommit = String(stdout || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(pinnedCommit)) throw new Error(`Git did not resolve ${ref} to a full commit SHA.`);
  return pinnedCommit.toLowerCase();
}

export async function createReleaseWorktreeAsync({ projectRoot, buildId, pinnedCommit, releaseRoot = null } = {}) {
  const root = releaseRoot ? resolve(releaseRoot) : join(tmpdir(), 'orbit-release-builds');
  const buildRoot = join(root, String(buildId || ''));
  const worktreePath = join(buildRoot, 'worktree');
  mkdirSync(dirname(worktreePath), { recursive: true });
  if (existsSync(worktreePath)) throw new Error(`Release worktree path already exists: ${worktreePath}`);
  await execGitInWorker(resolve(projectRoot), ['worktree', 'add', '--detach', worktreePath, pinnedCommit], {
    label: 'release-self-build:worktree-add',
    env: isolatedGitEnvironment(),
    timeout: 60_000,
  });
  const { stdout } = await execGitInWorker(worktreePath, ['rev-parse', 'HEAD'], {
    label: 'release-self-build:worktree-head',
    env: isolatedGitEnvironment(),
    timeout: 30_000,
  });
  const actualHead = String(stdout || '').trim().toLowerCase();
  if (actualHead !== String(pinnedCommit || '').toLowerCase()) {
    throw new Error(`Release worktree HEAD ${actualHead} does not match pinned commit ${pinnedCommit}.`);
  }
  return { buildRoot, worktreePath, actualHead };
}

export async function cleanupReleaseWorktreeAsync({ worktreePath, buildRoot = null } = {}) {
  const resolvedWorktree = resolve(String(worktreePath || '').trim());
  const resolvedBuildRoot = resolve(buildRoot || dirname(resolvedWorktree));
  if (!String(worktreePath || '').trim()
      || dirname(resolvedWorktree) !== resolvedBuildRoot
      || basename(resolvedWorktree).toLowerCase() !== 'worktree'
      || resolvedWorktree === resolvedBuildRoot) {
    return { ok: false, cleaned: false, error: 'Release worktree cleanup refused an invalid owned path.' };
  }

  const errors = [];
  let commonDir = null;
  if (existsSync(resolvedWorktree)) {
    try {
      const { stdout } = await execGitInWorker(resolvedWorktree, ['rev-parse', '--git-common-dir'], {
        label: 'release-self-build:worktree-common-dir', env: isolatedGitEnvironment(), timeout: 30_000,
      });
      commonDir = resolve(resolvedWorktree, String(stdout || '').trim());
    } catch (error) {
      errors.push(`common-dir:${error?.message || error}`);
    }
    if (commonDir) {
      const runGit = async (cwd, argv, { timeout = 60_000 } = {}) => {
        try {
          const { stdout } = await execGitInWorker(cwd, ['--git-dir', commonDir, ...argv], {
            label: 'release-self-build:worktree-remove', env: isolatedGitEnvironment(), timeout,
          });
          return { ok: true, status: 0, stdout: String(stdout || ''), stderr: '' };
        } catch (error) {
          return { ok: false, status: error?.status ?? 1, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || error?.message || error) };
        }
      };
      const removed = await removeOwnedWorktree(releaseRemovalRequest({ commonDir, resolvedWorktree, runGit }));
      if (!removed.ok) errors.push(`worktree-remove:${removed.error || removed.reason}`);
    }
  }

  // withoutAsar's callback MUST stay synchronous (see src/no-asar-fs.js) — the
  // asar-disable flag is process-global, so an async callback here would leak
  // it into unrelated concurrent work. This rmSync only ever touches a
  // just-created/just-removed build-owned temp tree, not the project itself,
  // and was not implicated in tonight's CPU capture (no unlink/rmdir in the
  // self-time list), so it is left as a documented sync survivor.
  try { withoutAsar(() => rmSync(resolvedBuildRoot, { recursive: true, force: true })); } catch (error) {
    errors.push(`filesystem-remove:${error?.message || error}`);
  }
  if (commonDir) {
    try {
      await execGitInWorker(commonDir, ['--git-dir', commonDir, 'worktree', 'prune'], {
        label: 'release-self-build:worktree-prune', env: isolatedGitEnvironment(), timeout: 30_000,
      });
    } catch (error) {
      errors.push(`worktree-prune:${error?.message || error}`);
    }
  }
  const cleaned = !existsSync(resolvedBuildRoot);
  const ok = cleaned && errors.length === 0;
  return {
    ok,
    cleaned,
    error: ok ? null : (errors.join('; ') || 'Owned release worktree remains.'),
    diagnostics: errors,
  };
}

export const ISOLATED_BUILD_ENV_FORWARD = Object.freeze([
  'npm_config_cache',
  'ELECTRON_BUILDER_CACHE',
  'TMP',
  'TEMP',
  'ORBIT_RELEASE_BUILD_ID',
  'ORBIT_RELEASE_BUILD',
  'ORBIT_SWEEP_SOURCE',
]);

export function resolveDispatchSweepSource(projectRoot) {
  return resolve(String(projectRoot || ''), '..', 'Sweep');
}

export function dispatchReleaseBuildEnvironment(projectRoot, { project } = {}) {
  const environment = { ORBIT_RELEASE_BUILD: '1' };
  if (!project || project === 'orbit') {
    environment.ORBIT_SWEEP_SOURCE = resolveDispatchSweepSource(projectRoot);
  }
  return environment;
}

export function isolatedBuildForwardedVariables(isolatedEnv = {}) {
  return Object.fromEntries(
    ISOLATED_BUILD_ENV_FORWARD
      .filter(name => isolatedEnv[name] !== undefined)
      .map(name => [name, isolatedEnv[name]]),
  );
}

export function createIsolatedBuildEnvironment({ buildRoot, buildId, projectRoot, project, baseEnv = process.env } = {}) {
  const npmCache = join(buildRoot, 'cache', 'npm');
  const electronBuilderCache = join(buildRoot, 'cache', 'electron-builder');
  const tempPath = join(buildRoot, 'tmp');
  for (const dir of [npmCache, electronBuilderCache, tempPath]) mkdirSync(dir, { recursive: true });
  return {
    ...baseEnv,
    npm_config_cache: npmCache,
    ELECTRON_BUILDER_CACHE: electronBuilderCache,
    TMP: tempPath,
    TEMP: tempPath,
    ORBIT_RELEASE_BUILD_ID: String(buildId || ''),
    ...dispatchReleaseBuildEnvironment(projectRoot, { project }),
  };
}

export function resolveDependencyCommand(worktreePath, targetConfig = {}, config = {}) {
  if (existsSync(join(worktreePath, 'package-lock.json'))) return 'npm ci --ignore-scripts';
  return null;
}

export function createProcessIdentity(pid, startedAt, hostIdentity = getReleaseHostIdentity()) {
  return `${hostIdentity}:${Number(pid) || 0}:${String(startedAt || '')}`;
}

export function getSelfBuildProcessStartMarker(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  if (process.platform === 'win32') {
    return null; // fail closed; Windows identity inspection is async
  }
  const probe = spawnSync('ps', ['-p', String(numeric), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  const marker = String(probe.stdout || '').trim();
  return probe.status === 0 && marker ? marker : null;
}

// Capture the command's lifetime tree root, using the same OS creation marker
// as inspectOwnedProcessTree. A cmd /c chain waits for all chained commands;
// its first release-test child is transient and must never become the owner.
// Missing inspection stays missing: wall-clock launch time is not an identity.
export async function captureSelfBuildProcessIdentity(pid, {
  platform = process.platform,
  hostIdentity = getReleaseHostIdentity(),
  inspectWindows = inspectWindowsProcess,
  processStartMarker = getSelfBuildProcessStartMarker,
} = {}) {
  const rootPid = Number(pid);
  let startedAt = null;
  if (Number.isInteger(rootPid) && rootPid > 0) {
    try {
      startedAt = platform === 'win32'
        ? (await inspectWindows(rootPid, { cache: false }))?.startedAt || null
        : processStartMarker(rootPid);
    } catch { /* unavailable OS identity must fail closed */ }
  }
  return {
    process_pid: Number.isInteger(rootPid) && rootPid > 0 ? rootPid : null,
    process_started_at: startedAt,
    process_identity: startedAt ? createProcessIdentity(rootPid, startedAt, hostIdentity) : null,
    process_group_or_job_id: Number.isInteger(rootPid) && rootPid > 0 ? `tree-root:${rootPid}` : null,
  };
}

export function inspectSelfBuildProcess(row, {
  pidAlive = isPidAlive,
  processStartMarker = getSelfBuildProcessStartMarker,
} = {}) {
  const pid = Number(row?.process_pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      running: false,
      identityMatches: false,
      processTreeDeathConfirmed: false,
      reason: 'process_pid_missing',
    };
  }
  if (!pidAlive(pid)) {
    return {
      running: false,
      identityMatches: false,
      // Root-PID absence is enough to reject reattachment, but it does not
      // prove that every descendant in the former process tree is dead.
      processTreeDeathConfirmed: false,
      reason: 'process_not_running',
    };
  }
  const liveStartMarker = processStartMarker(pid);
  const expectedIdentity = createProcessIdentity(pid, row.process_started_at, row.host_identity);
  const identityMatches = !!liveStartMarker
    && liveStartMarker === row.process_started_at
    && expectedIdentity === row.process_identity;
  const reason = identityMatches
    ? 'process_identity_match'
    : (liveStartMarker ? 'process_identity_mismatch' : 'process_identity_unknown');
  return {
    running: true,
    identityMatches,
    processTreeDeathConfirmed: false,
    liveStartMarker,
    reason,
  };
}

function execFileForInspection(file, args, execFileFn = execFile) {
  return new Promise((resolveCommand, rejectCommand) => {
    execFileFn(file, args, {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        rejectCommand(error);
        return;
      }
      resolveCommand(String(stdout || ''));
    });
  });
}

export async function enumerateWindowsProcessSnapshot({ rootPid, inspectImpl = inspectWindowsProcess, descendantsImpl = getWindowsDescendants } = {}) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0) throw new Error('Windows tree root PID is required.');
  const [rootRow, descendants] = await Promise.all([
    inspectImpl(root, { cache: false }),
    descendantsImpl(root, null, { maxResults: 256, cache: false }),
  ]);
  return [rootRow, ...descendants].filter(Boolean).map(row => ({
    pid: Number(row.pid), parentPid: Number(row.parentPid), pgid: null,
    startedAt: String(row.startedAt || '').trim() || null,
  }));
}

export async function enumerateDarwinProcessSnapshot({ execFileFn = execFile } = {}) {
  // BSD ps is present on supported macOS hosts. lstart intentionally matches
  // getSelfBuildProcessStartMarker(), while PGID lets the verifier detect a
  // same-group process that is not part of the recorded root's ancestry.
  const output = await execFileForInspection('ps', [
    '-axo',
    'pid=,ppid=,pgid=,lstart=',
  ], execFileFn);
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      pgid: Number(match[3]),
      startedAt: match[4].trim() || null,
    });
  }
  return rows;
}

async function enumeratePlatformProcessSnapshot(platform, rootPid) {
  if (platform === 'win32') return enumerateWindowsProcessSnapshot({ rootPid });
  if (platform === 'darwin') return enumerateDarwinProcessSnapshot();
  throw new Error(`Process-tree inspection is unsupported on ${platform}.`);
}

function recordedRoot(buildRow) {
  const pid = Number(buildRow?.process_pid);
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    identity: String(buildRow?.process_identity || '').trim() || null,
    startedAt: String(buildRow?.process_started_at || '').trim() || null,
  };
}

function normalizeSnapshot(snapshot, hostIdentity) {
  if (!Array.isArray(snapshot)) throw new Error('Process enumerator did not return an array.');
  const processes = [];
  const seen = new Set();
  for (const raw of snapshot) {
    const pid = Number(raw?.pid);
    const parentPid = Number(raw?.parentPid);
    const pgid = raw?.pgid == null ? null : Number(raw.pgid);
    // Windows includes the System Idle Process as PID 0. It is not an
    // inspectable build-tree member, so omit it without weakening validation
    // for every positive PID.
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (seen.has(pid)) throw new Error('Process enumerator returned a duplicate PID.');
    seen.add(pid);
    const startedAt = String(raw?.startedAt || '').trim() || null;
    processes.push({
      pid,
      parentPid: Number.isInteger(parentPid) && parentPid >= 0 ? parentPid : null,
      pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : null,
      startedAt,
      identity: startedAt ? createProcessIdentity(pid, startedAt, hostIdentity) : null,
    });
  }
  return processes;
}

function parseProcessGroupDescriptor(value, rootPid, platform) {
  const groupId = String(value || '').trim() || null;
  if (!groupId) return { groupId, mode: 'tree', id: rootPid };
  const tree = groupId.match(/^(?:shell-root|tree-root):(\d+)$/);
  if (tree) return { groupId, mode: 'tree', id: Number(tree[1]) };
  const posixGroup = groupId.match(/^(?:pgid|process-group):(\d+)$/);
  if (platform === 'darwin' && posixGroup) {
    return { groupId, mode: 'group', id: Number(posixGroup[1]) };
  }
  if (platform === 'darwin' && /^\d+$/.test(groupId)) {
    return { groupId, mode: 'group', id: Number(groupId) };
  }
  return { groupId, mode: 'unsupported', id: null };
}

function compareProcessStartOrder(child, parent) {
  const childTime = Date.parse(child.startedAt);
  const parentTime = Date.parse(parent.startedAt);
  if (!Number.isFinite(childTime) || !Number.isFinite(parentTime)) return 'unknown';
  return childTime >= parentTime ? 'valid' : 'mismatch';
}

function proveAncestry(member, rootPid, byPid) {
  if (member.pid === rootPid) return { verdict: 'owned' };
  const visited = new Set([member.pid]);
  let current = member;
  while (current.pid !== rootPid) {
    if (!current.startedAt) return { verdict: 'unknown', reason: `member_identity_unavailable:${current.pid}` };
    const parent = byPid.get(current.parentPid);
    if (!parent || visited.has(parent.pid)) {
      return { verdict: 'mismatch', reason: `member_not_in_recorded_ancestry:${member.pid}` };
    }
    if (!parent.startedAt) return { verdict: 'unknown', reason: `member_identity_unavailable:${parent.pid}` };
    const order = compareProcessStartOrder(current, parent);
    if (order === 'unknown') return { verdict: 'unknown', reason: `member_start_time_unusable:${member.pid}` };
    if (order === 'mismatch') return { verdict: 'mismatch', reason: `ancestry_identity_mismatch:${member.pid}` };
    visited.add(parent.pid);
    current = parent;
  }
  return { verdict: 'owned' };
}

function collectTreeMembers(rootPid, processes) {
  const memberPids = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const processRow of processes) {
      if (!memberPids.has(processRow.pid) && memberPids.has(processRow.parentPid)) {
        memberPids.add(processRow.pid);
        changed = true;
      }
    }
  }
  return processes.filter(processRow => memberPids.has(processRow.pid));
}

function publicProcessIdentity(processRow) {
  return {
    pid: processRow?.pid ?? null,
    identity: processRow?.identity ?? null,
    startedAt: processRow?.startedAt ?? null,
  };
}

export async function inspectOwnedProcessTree(buildRow, {
  platform = process.platform,
  enumerateProcesses = enumeratePlatformProcessSnapshot,
} = {}) {
  const expectedRoot = recordedRoot(buildRow);
  const descriptor = parseProcessGroupDescriptor(
    buildRow?.process_group_or_job_id,
    expectedRoot.pid,
    platform,
  );
  const result = (verdict, reason, root = expectedRoot, members = []) => ({
    verdict,
    root: publicProcessIdentity(root),
    members: members.map(publicProcessIdentity).sort((a, b) => a.pid - b.pid),
    groupId: descriptor.groupId,
    reason,
  });

  if (!expectedRoot.pid) return result('unknown', 'recorded_root_pid_missing');
  if (!expectedRoot.startedAt || !expectedRoot.identity || !String(buildRow?.host_identity || '').trim()) {
    return result('unknown', 'recorded_root_identity_missing');
  }
  if (buildRow?.host_platform && buildRow.host_platform !== platform) {
    return result('unknown', `recorded_host_platform_mismatch:${buildRow.host_platform}`);
  }
  if (descriptor.mode === 'unsupported'
    || (descriptor.mode === 'tree' && descriptor.id !== expectedRoot.pid)) {
    return result('unknown', 'recorded_group_or_tree_not_enumerable');
  }

  let processes;
  try {
    const snapshot = await enumerateProcesses(platform, expectedRoot.pid);
    processes = normalizeSnapshot(snapshot, buildRow.host_identity);
  } catch (error) {
    return result('unknown', `process_enumeration_failed:${error?.message || error}`);
  }
  const byPid = new Map(processes.map(processRow => [processRow.pid, processRow]));
  const liveRoot = byPid.get(expectedRoot.pid);
  if (!liveRoot) return result('unknown', 'recorded_root_not_running');
  if (!liveRoot.startedAt || !liveRoot.identity) {
    return result('unknown', 'live_root_identity_unavailable', liveRoot);
  }
  if (liveRoot.startedAt !== expectedRoot.startedAt || liveRoot.identity !== expectedRoot.identity) {
    return result('mismatch', 'recorded_root_identity_mismatch', liveRoot, [liveRoot]);
  }

  const candidates = descriptor.mode === 'group'
    ? processes.filter(processRow => processRow.pgid === descriptor.id)
    : collectTreeMembers(expectedRoot.pid, processes);
  if (!candidates.some(processRow => processRow.pid === expectedRoot.pid)) {
    return result('mismatch', 'recorded_root_not_in_enumerated_group', liveRoot, candidates);
  }
  for (const member of candidates) {
    const proof = proveAncestry(member, expectedRoot.pid, byPid);
    if (proof.verdict !== 'owned') return result(proof.verdict, proof.reason, liveRoot, candidates);
  }
  return result('owned', `enumerated_${descriptor.mode}_members_owned`, liveRoot, candidates);
}

export function inspectSelfBuildArtifactRoot(row) {
  const artifactRoot = String(row?.artifact_root || '').trim();
  if (!artifactRoot) return { exists: false, looksCompleteForBuild: false };
  try {
    const absoluteRoot = resolve(artifactRoot);
    const pathContainsBuildId = absoluteRoot.split(/[\\/]+/).includes(String(row.build_id || ''));
    const exists = statSync(absoluteRoot).isDirectory();
    return {
      exists,
      looksCompleteForBuild: exists && pathContainsBuildId,
      artifactRoot: absoluteRoot,
    };
  } catch {
    return { exists: false, looksCompleteForBuild: false, artifactRoot: resolve(artifactRoot) };
  }
}

function persistStartupOutcome(db, row, outcome, reason) {
  const timestamp = nowIso();
  const updates = {
    phase: outcome,
    finished_at: timestamp,
    terminal_failure_reason: reason,
  };
  if (outcome === 'interrupted') updates.interrupted_at = timestamp;
  if (outcome === 'cancelled') {
    updates.cancelled_at = timestamp;
    updates.cancellation_confirmed_at = timestamp;
  }
  const assignments = Object.keys(updates).map(column => `${column} = @${column}`).join(', ');
  const result = db.prepare(`
    UPDATE self_builds
       SET ${assignments}
     WHERE build_id = @build_id AND phase = @expected_phase
  `).run({
    ...updates,
    build_id: row.build_id,
    expected_phase: row.phase,
  });
  if (result.changes !== 1) {
    throw new Error(`Self-build ${row.build_id} changed phase during startup reconciliation.`);
  }
  return timestamp;
}

function hasTable(db, tableName) {
  return !!db.prepare(`
    SELECT 1
      FROM sqlite_master
     WHERE type = 'table' AND name = ?
  `).get(String(tableName || ''));
}

function closeLegacyBuildForStartupOutcome(db, row, outcome, finishedAt) {
  if (!hasTable(db, 'builds')) return { closed: 0 };
  const status = outcome === 'cancelled' ? 'cancelled' : 'failed';
  const result = db.prepare(`
    UPDATE builds
       SET status = @status,
           finished_at = @finished_at
     WHERE id = @id
       AND status IN ('preparing', 'running')
       AND finished_at IS NULL
  `).run({
    id: row.legacy_build_id,
    status,
    finished_at: finishedAt,
  });
  return { closed: result.changes };
}

function releaseStartupBuildLocks(db, buildId) {
  if (!hasTable(db, 'release_build_locks')) return { released: 0 };
  const locks = db.prepare(`
    SELECT lock_key
      FROM release_build_locks
     WHERE owner_build_id = ?
  `).all(String(buildId || ''));
  return {
    released: locks.reduce(
      (count, lock) => count + releaseReleaseBuildLock({
        db,
        buildId,
        lockKey: lock.lock_key,
      }).released,
      0,
    ),
  };
}

function persistStartupTerminalOutcome(db, row, outcome, reason) {
  const persist = () => {
    const finishedAt = persistStartupOutcome(db, row, outcome, reason);
    const legacyBuild = closeLegacyBuildForStartupOutcome(db, row, outcome, finishedAt);
    const lock = releaseStartupBuildLocks(db, row.build_id);
    return { finishedAt, legacyBuild, lock };
  };
  return typeof db.transaction === 'function' ? db.transaction(persist)() : persist();
}

export function sweepOrphanedReleaseBuildLocks({ db } = {}) {
  if (!db) throw new Error('A database is required to sweep orphaned release-build locks.');
  if (!hasTable(db, 'release_build_locks') || !hasTable(db, 'self_builds')) return { released: 0 };
  const terminalPlaceholders = SELF_BUILD_RECONCILIATION_TERMINAL_PHASES.map(() => '?').join(', ');
  const locks = db.prepare(`
    SELECT lock_key, owner_build_id
      FROM release_build_locks AS lock_row
     WHERE NOT EXISTS (
       SELECT 1
         FROM self_builds
        WHERE self_builds.build_id = lock_row.owner_build_id
          AND self_builds.phase NOT IN (${terminalPlaceholders})
     )
  `).all(...SELF_BUILD_RECONCILIATION_TERMINAL_PHASES);
  return {
    released: locks.reduce(
      (count, lock) => count + releaseReleaseBuildLock({
        db,
        buildId: lock.owner_build_id,
        lockKey: lock.lock_key,
      }).released,
      0,
    ),
  };
}

export function reconcileSelfBuildsOnStartup({
  db,
  inspectProcess = inspectSelfBuildProcess,
  inspectArtifactRoot = inspectSelfBuildArtifactRoot,
  cleanupWorktree = cleanupReleaseWorktree,
  deferOwnedProcessRows = false,
} = {}) {
  if (!db) throw new Error('A database is required to reconcile self-builds at startup.');
  const terminalPlaceholders = SELF_BUILD_RECONCILIATION_TERMINAL_PHASES.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT *
      FROM self_builds
     WHERE phase NOT IN (${terminalPlaceholders})
     ORDER BY created_at, build_id
  `).all(...SELF_BUILD_RECONCILIATION_TERMINAL_PHASES);
  const records = [];
  const preProcessPhases = new Set([
    'requested', 'locked', 'pinned', 'worktree_created', 'dependencies_ready',
  ]);
  const identityCheckedPhases = new Set(['building', 'verifying']);
  const inspectProcessSafely = (row) => {
    try {
      return inspectProcess(row);
    } catch (error) {
      // A failed probe cannot establish that the build process is gone. Keep
      // its state and worktree until a future server startup can inspect it.
      return {
        running: null,
        identityMatches: false,
        processTreeDeathConfirmed: false,
        reason: `process_probe_error:${error?.message || error}`,
      };
    }
  };
  const processMayStillOwnWorktree = (processEvidence) => processEvidence?.running !== false;
  const cleanupInterruptedWorktree = (row, processEvidence) => {
    if (!row.worktree_path) return null;
    // Worktree removal is irreversible relative to a running build. The
    // reconciler may only remove a tree after positive process-tree death
    // evidence; a missing PID, an inspection failure, or a live PID is not
    // sufficient proof.
    if (processMayStillOwnWorktree(processEvidence)
      || processEvidence?.processTreeDeathConfirmed !== true) {
      return {
        ok: false,
        cleaned: false,
        skipped: true,
        error: 'Release worktree cleanup deferred until process-tree death is confirmed.',
      };
    }
    return cleanupWorktree({
      worktreePath: row.worktree_path,
      buildRoot: dirname(resolve(row.worktree_path)),
    });
  };

  for (const row of rows) {
    if (deferOwnedProcessRows
      && row.process_pid
      && row.process_started_at
      && row.process_identity) {
      records.push({
        buildId: row.build_id,
        phase: row.phase,
        outcome: row.phase,
        rule: 'async_orphan_owner_reconciliation_authoritative',
        changed: false,
      });
      continue;
    }
    if (row.phase === 'artifact_staging') {
      records.push({
        buildId: row.build_id,
        phase: row.phase,
        outcome: row.phase,
        rule: 'filesystem_recovery_scheduled',
        changed: false,
      });
      continue;
    }
    if (preProcessPhases.has(row.phase)) {
      const processEvidence = inspectProcessSafely(row);
      if (processMayStillOwnWorktree(processEvidence)) {
        records.push({
          buildId: row.build_id,
          phase: row.phase,
          outcome: row.phase,
          rule: `pre_process_phase_process_possibly_live:${processEvidence.reason || 'unknown'}`,
          changed: false,
          processEvidence,
        });
        continue;
      }
      const rule = 'pre_process_phase_interrupted';
      // `requested` intentionally bypasses the ordinary graph here: startup
      // reconciliation is a recovery classification, not a runtime action.
      persistStartupTerminalOutcome(db, row, 'interrupted', `startup_reconciliation:${row.phase}:${rule}`);
      const cleanup = cleanupInterruptedWorktree(row, processEvidence);
      records.push({ buildId: row.build_id, phase: row.phase, outcome: 'interrupted', rule, changed: true, processEvidence, cleanup });
      continue;
    }

    if (identityCheckedPhases.has(row.phase)) {
      const processEvidence = inspectProcessSafely(row);
      const artifactEvidence = row.phase === 'artifact_staging' || row.phase === 'verifying'
        ? inspectArtifactRoot(row)
        : null;
      if (processEvidence.identityMatches) {
        records.push({
          buildId: row.build_id,
          phase: row.phase,
          outcome: row.phase,
          rule: 'process_identity_match_reported_no_reattachment',
          changed: false,
          processEvidence,
          artifactEvidence,
        });
        continue;
      }
      if (processMayStillOwnWorktree(processEvidence)) {
        records.push({
          buildId: row.build_id,
          phase: row.phase,
          outcome: row.phase,
          rule: `process_possibly_live:${processEvidence.reason || 'unknown'}`,
          changed: false,
          processEvidence,
          artifactEvidence,
        });
        continue;
      }
      const artifactNote = artifactEvidence?.looksCompleteForBuild
        ? ':artifact_root_present_unvalidated'
        : '';
      const rule = `process_identity_mismatch:${processEvidence.reason || 'unknown'}${artifactNote}`;
      persistStartupTerminalOutcome(db, row, 'interrupted', `startup_reconciliation:${row.phase}:${rule}`);
      const cleanup = cleanupInterruptedWorktree(row, processEvidence);
      records.push({
        buildId: row.build_id,
        phase: row.phase,
        outcome: 'interrupted',
        rule,
        changed: true,
        processEvidence,
        artifactEvidence,
        cleanup,
      });
      continue;
    }

    if (row.phase === 'cancelling') {
      const processEvidence = inspectProcessSafely(row);
      if (processMayStillOwnWorktree(processEvidence)) {
        records.push({
          buildId: row.build_id,
          phase: row.phase,
          outcome: row.phase,
          rule: `cancelling_process_possibly_live:${processEvidence.reason || 'unknown'}`,
          changed: false,
          processEvidence,
        });
        continue;
      }
      const confirmedDead = processEvidence.processTreeDeathConfirmed === true
        || !!row.cancellation_confirmed_at;
      const outcome = confirmedDead ? 'cancelled' : 'cancellation_unconfirmed';
      const rule = confirmedDead
        ? 'cancelling_process_confirmed_dead'
        : 'cancelling_process_death_unconfirmed';
      persistStartupTerminalOutcome(db, row, outcome, `startup_reconciliation:cancelling:${rule}`);
      const cleanup = confirmedDead ? cleanupInterruptedWorktree(row, processEvidence) : null;
      records.push({
        buildId: row.build_id,
        phase: row.phase,
        outcome,
        rule,
        changed: true,
        processEvidence,
        cleanup,
      });
    }
  }
  sweepOrphanedReleaseBuildLocks({ db });
  return records;
}
