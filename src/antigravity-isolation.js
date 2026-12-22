import { runTrailerArgs } from './orbit-run-trailer.js';
import { spawnSync } from './instrumented-child-process.js';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import {
  access as accessAsync,
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  rm as rmAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  PROCESS_IDENTITY_RESULTS,
  _resetProcessIdentityCacheForTests,
  compareExactRegisteredProcess,
  compareProcessIdentity,
  isProcessIdentityLive,
  processStartIdentity,
  processStartIdentityAsync,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { boundedIsolationError } from './worktree-run-isolation.js';
import { ACTIVE_QUEUE_STATUSES, reservationOccupiesCapacity } from './worktree-isolation-contracts.js';
import { isProcessAlive } from './utils/process-alive.js';
import { runGitInWorker } from './git-executor.js';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { assertNotCanonicalTree, removeRunOrPoolTree } from './worktree-delete-containment.js';

export {
  _resetProcessIdentityCacheForTests,
  compareExactRegisteredProcess,
  compareProcessIdentity,
  isProcessIdentityLive,
  processStartIdentity,
  processStartIdentityAsync,
  verifyProcessIdentity,
};

export const ANTIGRAVITY_CLAIM_STATES = Object.freeze({
  PROVISIONING: 'provisioning',
  RUNNING: 'running',
  INTEGRATING: 'integrating',
  COMPLETE: 'complete',
  CONFLICT: 'conflict',
  FAILED: 'failed',
  CLEANUP_PENDING: 'cleanup_pending',
});

const ANTIGRAVITY_CLAIM_COLUMNS = `id, queue_row_id, session_id, slug, runner, parallel_slot, sandbox_id,
  canonical_head_at_claim, execution_branch, worktree_path, run_token, state, owner_pid,
  owner_process_started_at, created_at, updated_at,
  substr(cleanup_error, 1, 16384) AS cleanup_error, integration_branch, integration_commit`;

export const ANTIGRAVITY_ACTIVE_CLAIM_STATES = Object.freeze([
  ANTIGRAVITY_CLAIM_STATES.PROVISIONING,
  ANTIGRAVITY_CLAIM_STATES.RUNNING,
  ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
  ANTIGRAVITY_CLAIM_STATES.CLEANUP_PENDING,
]);

export const ANTIGRAVITY_RUN_SANDBOX_ROOT = join(homedir(), '.orbit', 'run-sandboxes');
export const ANTIGRAVITY_REAPER_MIN_AGE_MS = 5 * 60 * 1000;
// Measured 2026-09-16 on Image Studio (15,574 files, q12209): `git worktree add`
// checkout took 180,604ms (180.6s) under disk load. A 240_000ms (4 min) budget provides
// headroom above the 180.6s measurement while remaining bounded.
export const ANTIGRAVITY_WORKTREE_ADD_TIMEOUT_MS = 240_000;
const OWNER_MARKER = '.orbit-run-owner.json';
const ACTIVE_SQL = ANTIGRAVITY_ACTIVE_CLAIM_STATES.map(() => '?').join(',');
const ACTIVE_QUEUE_STATE_SET = new Set(ACTIVE_QUEUE_STATUSES);

function safeSegment(value, fallback = 'run') {
  const normalized = String(value || '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 48);
  return normalized || fallback;
}

// #7603 — CONFINED TO THE SYNCHRONOUS LAUNCH API.
//
// `provisionAntigravityWorktree` / `reserveAntigravityRunClaim` / `frozenCanonicalHead`
// below are synchronous by contract (their callers and the isolation suites use the
// returned value directly), so this runner survives for them alone. Nothing on the
// integration path (`integrateAntigravityRun`), the removal path
// (`cleanupAntigravityWorktree`, `reapAntigravityRunWorktrees`) or the removal calls
// they drive (`removeOwnedWorktree`, `publishCanonicalCommit`) may use it: measured
// 2026-09-17 on the Orbit repository, a single integration blocked the main thread for
// ~6.5s of `worktree add` checkout plus ~1.0s of `worktree remove --force` plus
// 0.05-0.6s per read, which is what made a 30s freeze capture spend 16.6s in
// spawnSync. Those paths now run through `runGitAsync` (src/git-executor.js worker).
function runGit(cwd, args, { env = {}, timeout = 60_000 } = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.ORBIT_RUN_TOKEN;
  delete childEnv.ORBIT_RUN_STATE_DIR;
  delete childEnv.ORBIT_RUN_LINEAGE_DIR;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  if (Number.isFinite(configCount) && configCount > 0) {
    for (let i = 0; i < configCount; i += 1) {
      delete childEnv[`GIT_CONFIG_KEY_${i}`];
      delete childEnv[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, Object.fromEntries(Object.entries(env).filter(([, value]) => value != null)));
  const result = spawnSync('git', args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout,
    windowsHide: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error || null,
  };
}

async function runGitAsync(cwd, args, { env = {}, timeout = 60_000 } = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.ORBIT_RUN_TOKEN;
  delete childEnv.ORBIT_RUN_STATE_DIR;
  delete childEnv.ORBIT_RUN_LINEAGE_DIR;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  if (Number.isFinite(configCount) && configCount > 0) {
    for (let i = 0; i < configCount; i += 1) {
      delete childEnv[`GIT_CONFIG_KEY_${i}`];
      delete childEnv[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, Object.fromEntries(Object.entries(env).filter(([, value]) => value != null)));
  let result;
  try {
    result = await runGitInWorker(cwd, args, {
      env: childEnv, encoding: 'utf8', timeout,
      windowsHide: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024,
      label: 'antigravity-isolation',
    });
  } catch (error) {
    // #7603 — the worker-backed executor rejects on its own bounded failures
    // (ETIMEDOUT, worker loss) where spawnSync handed back a result carrying
    // `error`. Answering with the same shape keeps every caller's existing
    // branch and error text intact; an unhandled rejection here would replace
    // the module's own message ('could not create integration worktree', ...)
    // with the executor's.
    result = { status: null, stdout: '', stderr: '', ...(error?.result || {}), error };
  }
  return {
    ok: result.status === 0,
    status: result.status ?? null,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error || null,
  };
}

function gitError(label, result) {
  return new Error(`${label}: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
}

function immediateTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn).immediate();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}

export function ensureAntigravityIsolationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_launch_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      runner TEXT NOT NULL,
      parallel_slot INTEGER NOT NULL,
      sandbox_id TEXT NOT NULL,
      canonical_head_at_claim TEXT NOT NULL,
      execution_branch TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      run_token TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      owner_pid INTEGER,
      owner_process_started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      cleanup_error TEXT,
      integration_branch TEXT,
      integration_commit TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runner_launch_claims_active
      ON runner_launch_claims(slug, state, parallel_slot);
  `);
}

export function frozenCanonicalHead(canonicalRoot) {
  const result = runGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD'], {
    env: { GIT_INDEX_FILE: undefined },
    timeout: 10_000,
  });
  if (!result.ok || !/^[0-9a-f]{40}$/i.test(result.stdout)) throw gitError('could not freeze canonical HEAD', result);
  return result.stdout;
}

export async function frozenCanonicalHeadAsync(canonicalRoot) {
  const result = await runGitAsync(canonicalRoot, ['rev-parse', '--verify', 'HEAD'], {
    env: { GIT_INDEX_FILE: undefined }, timeout: 10_000,
  });
  if (!result.ok || !/^[0-9a-f]{40}$/i.test(result.stdout)) throw gitError('could not freeze canonical HEAD', result);
  return result.stdout;
}

export function reserveAntigravityRunClaim({
  db,
  queueRowId,
  sessionId,
  slug,
  maxParallel = 3,
  canonicalRoot,
  sandboxRoot = ANTIGRAVITY_RUN_SANDBOX_ROOT,
  runToken = randomUUID(),
  now = new Date().toISOString(),
  isAlive = isProcessAlive,
  canonicalHeadAtClaim = null,
  ownerProcessStartedAt = undefined,
} = {}) {
  if (!db || !queueRowId || !sessionId || !slug || !canonicalRoot) throw new Error('Antigravity run claim metadata is incomplete');
  ensureAntigravityIsolationSchema(db);
  const frozenHead = canonicalHeadAtClaim == null
    ? frozenCanonicalHead(canonicalRoot)
    : String(canonicalHeadAtClaim).trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/i.test(frozenHead)) throw new Error('Antigravity canonical HEAD is invalid');
  const frozenOwnerProcessStartedAt = ownerProcessStartedAt === undefined
    ? processStartIdentity()
    : (ownerProcessStartedAt == null ? null : String(ownerProcessStartedAt));
  const tokenPart = safeSegment(runToken, 'token').slice(0, 12);
  const safeSlug = safeSegment(slug, 'project');
  const sandboxId = `q${Number(queueRowId)}-${tokenPart}`;
  const worktreePath = resolve(sandboxRoot, safeSlug, sandboxId);
  const executionBranch = `orbit/agy/q${Number(queueRowId)}-${tokenPart}`;
  const limit = Math.max(1, Number(maxParallel) || 3);

  return immediateTransaction(db, () => {
    const existing = db.prepare(`SELECT ${ANTIGRAVITY_CLAIM_COLUMNS} FROM runner_launch_claims WHERE queue_row_id = ?`).get(queueRowId);
    if (existing && ANTIGRAVITY_ACTIVE_CLAIM_STATES.includes(existing.state)) {
      return { ok: true, claim: existing, reason: 'existing-active-claim' };
    }
    // A retry of the same queue row owns a new token/path/branch. Terminal claims
    // no longer own a slot and may be replaced only after their worktree cleanup
    // completed (cleanup_pending is active and returned above).
    if (existing) db.prepare('DELETE FROM runner_launch_claims WHERE id = ?').run(existing.id);

    const activePromptCount = Number(db.prepare(`
      SELECT COUNT(*) AS count FROM prompts
       WHERE project = ? AND status IN ('launching','running')
    `).get(slug)?.count || 0);
    if (activePromptCount > limit) return { ok: false, claim: null, reason: 'max-parallel-reached' };

    // Occupancy is DERIVED, never read out of `state`. A claim owns its slot
    // only while its queue row is live and its owner process has not provably
    // died; a terminal row or a dead owner makes the claim inert WITHOUT any
    // cleanup step having to run and without the row being deleted.
    const occupied = new Set(db.prepare(`
      SELECT c.parallel_slot AS parallel_slot, c.owner_pid AS owner_pid, p.status AS queue_status
        FROM runner_launch_claims c
        LEFT JOIN prompts p ON p.id = c.queue_row_id
       WHERE c.slug = ?
       ORDER BY c.parallel_slot
    `).all(slug)
      .filter(row => reservationOccupiesCapacity(
        { queueStatus: row.queue_status, ownerPid: row.owner_pid }, { isAlive },
      ))
      .map(row => Number(row.parallel_slot)));
    let parallelSlot = null;
    for (let slot = 1; slot <= limit; slot += 1) {
      if (!occupied.has(slot)) { parallelSlot = slot; break; }
    }
    if (parallelSlot == null) return { ok: false, claim: null, reason: 'max-parallel-reached' };

    db.prepare(`
      INSERT INTO runner_launch_claims (
        queue_row_id, session_id, slug, runner, parallel_slot, sandbox_id,
        canonical_head_at_claim, execution_branch, worktree_path, run_token,
        state, owner_pid, owner_process_started_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'antigravity', ?, ?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, ?)
    `).run(
      queueRowId, sessionId, slug, parallelSlot, sandboxId, frozenHead,
      executionBranch, worktreePath, runToken, process.pid, frozenOwnerProcessStartedAt, now, now,
    );
    return {
      ok: true,
      claim: db.prepare(`SELECT ${ANTIGRAVITY_CLAIM_COLUMNS} FROM runner_launch_claims WHERE queue_row_id = ?`).get(queueRowId),
      reason: 'reserved',
    };
  });
}

export async function reserveAntigravityRunClaimAsync(options = {}) {
  const [canonicalHeadAtClaim, ownerProcessStartedAt] = await Promise.all([
    frozenCanonicalHeadAsync(options.canonicalRoot),
    processStartIdentityAsync(process.pid),
  ]);
  return reserveAntigravityRunClaim({
    ...options,
    canonicalRoot: options.canonicalRoot,
    canonicalHeadAtClaim,
    ownerProcessStartedAt,
  });
}

export async function markAntigravityClaimRunning(db, queueRowId, pid) {
  ensureAntigravityIsolationSchema(db);
  const identity = await processStartIdentityAsync(pid);
  const result = db.prepare(`
    UPDATE runner_launch_claims
       SET state = 'running', owner_pid = ?, owner_process_started_at = ?, updated_at = ?
     WHERE queue_row_id = ? AND state = 'provisioning'
  `).run(pid || null, identity, new Date().toISOString(), queueRowId);
  if (result.changes === 1) {
    const claim = db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE queue_row_id = ?').get(queueRowId);
    const markerPath = claim?.worktree_path ? join(claim.worktree_path, OWNER_MARKER) : null;
    if (markerPath && existsSync(markerPath)) {
      try {
        const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
        writeFileSync(markerPath, `${JSON.stringify({
          ...marker,
          ownerPid: Number(pid) || null,
          ownerProcessStartedAt: identity,
          processBoundAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8');
      } catch { /* DB identity remains authoritative; reaper fails safe */ }
    }
  }
  return result.changes === 1;
}

export function transitionAntigravityClaim(db, queueRowId, fromStates, nextState, patch = {}) {
  ensureAntigravityIsolationSchema(db);
  const states = Array.isArray(fromStates) ? fromStates : [fromStates];
  if (!states.length) return false;
  const allowedPatch = {
    cleanup_error: patch.cleanupError == null ? null : boundedIsolationError(patch.cleanupError),
    integration_branch: patch.integrationBranch ?? null,
    integration_commit: patch.integrationCommit ?? null,
  };
  const placeholders = states.map(() => '?').join(',');
  const result = db.prepare(`
    UPDATE runner_launch_claims
       SET state = ?, updated_at = ?, cleanup_error = COALESCE(?, cleanup_error),
           integration_branch = COALESCE(?, integration_branch),
           integration_commit = COALESCE(?, integration_commit)
     WHERE queue_row_id = ? AND state IN (${placeholders})
  `).run(nextState, new Date().toISOString(), allowedPatch.cleanup_error, allowedPatch.integration_branch,
    allowedPatch.integration_commit, queueRowId, ...states);
  return result.changes === 1;
}

export function getAntigravityRunClaim(db, queueRowId) {
  ensureAntigravityIsolationSchema(db);
  return db.prepare(`SELECT ${ANTIGRAVITY_CLAIM_COLUMNS} FROM runner_launch_claims WHERE queue_row_id = ?`).get(queueRowId) || null;
}

function preservedScaffoldError(worktreePath, detail) {
  return new Error(`Antigravity worktree scaffold holds work and was preserved: ${worktreePath} — ${detail}`);
}

function worktreeIsRegistered(canonicalRoot, worktreePath, runGitImpl) {
  const listed = runGitImpl(canonicalRoot, ['worktree', 'list', '--porcelain'], { timeout: 15_000 });
  if (!listed.ok) return false;
  const normalize = value => {
    const slashed = resolve(value).replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const target = normalize(worktreePath);
  return listed.stdout.split(/\r?\n/).some(line => line.startsWith('worktree ')
    && normalize(line.slice('worktree '.length).trim()) === target);
}

/**
 * The sandbox path and execution branch are derived from the claim, so every
 * retry of the same queue row targets the SAME scaffold. Provisioning is
 * therefore idempotent: a leftover that provably holds no work is reused (or,
 * when it is not a usable worktree, discarded and recreated); a leftover that
 * holds ANY work is preserved and the launch fails loudly naming it.
 *
 * Returns { reused, branchExists }. Throws only to preserve real work.
 */
function reconcileExistingScaffold({ canonicalRoot, worktreePath, branch, baseCommit, runGitImpl }) {
  const branchHead = runGitImpl(canonicalRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], { timeout: 10_000 });
  const branchExists = branchHead.ok && /^[0-9a-f]{40}$/i.test(branchHead.stdout);
  if (branchExists && branchHead.stdout !== baseCommit) {
    const ahead = runGitImpl(canonicalRoot, ['rev-list', `${baseCommit}..${branchHead.stdout}`], { timeout: 15_000 });
    const commits = ahead.ok ? ahead.stdout.split(/\r?\n/).filter(Boolean) : [branchHead.stdout];
    throw preservedScaffoldError(worktreePath, `branch ${branch} is at ${branchHead.stdout}, ${commits.length} commit(s) beyond the frozen base ${baseCommit}: ${commits.slice(0, 10).join(', ')}`);
  }
  if (!existsSync(worktreePath)) {
    // The directory is gone but Git may still hold its registration, which would
    // reject `worktree add` on the same path. Pruning only drops admin data for
    // worktrees whose directories are already absent.
    if (branchExists) runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  }

  const discardCorruptScaffold = () => {
    removeRunOrPoolTree(
      worktreePath,
      canonicalRoot,
      { recursive: true, force: true, maxRetries: 3 },
      'antigravity-corrupt-scaffold-cleanup',
    );
    runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  };

  if (!worktreeIsRegistered(canonicalRoot, worktreePath, runGitImpl)) {
    let leftovers;
    try {
      leftovers = readdirSync(worktreePath).filter(name => name !== OWNER_MARKER);
    } catch (error) {
      throw preservedScaffoldError(worktreePath, `path could not be inspected: ${error?.message || error}`);
    }
    if (leftovers.length) {
      throw preservedScaffoldError(worktreePath, `path is not a registered worktree of ${canonicalRoot} and holds ${leftovers.length} unattributable entr${leftovers.length === 1 ? 'y' : 'ies'}: ${leftovers.slice(0, 10).join(', ')}`);
    }
    // Bare scaffold: nothing but the run-owner marker. Removal is a recursive
    // directory delete on purpose — `git worktree remove` is the one operation
    // that follows a node_modules junction into the canonical checkout.
    removeRunOrPoolTree(
      worktreePath,
      canonicalRoot,
      { recursive: true, force: true, maxRetries: 3 },
      'antigravity-stale-scaffold-cleanup',
    );
    runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  }

  // Verify worktree index exists and HEAD is checked out
  const gitDirRes = runGitImpl(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
  const indexPath = gitDirRes.ok && gitDirRes.stdout ? join(gitDirRes.stdout.trim(), 'index') : null;
  const indexExists = indexPath && existsSync(indexPath);

  if (!indexExists) {
    return discardCorruptScaffold();
  }

  const head = runGitImpl(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
  if (!head.ok || head.stdout !== baseCommit) {
    return discardCorruptScaffold();
  }
  const checkedOut = runGitImpl(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10_000 });
  if (!checkedOut.ok || checkedOut.stdout !== branch) {
    return discardCorruptScaffold();
  }
  const dirty = runGitImpl(worktreePath, ['status', '--porcelain', '--untracked-files=no'], { timeout: 30_000 });
  if (!dirty.ok) {
    return discardCorruptScaffold();
  }
  if (dirty.stdout) {
    throw preservedScaffoldError(worktreePath, `worktree has uncommitted tracked changes: ${dirty.stdout.split(/\r?\n/).filter(Boolean).slice(0, 10).join('; ')}`);
  }
  return { reused: true, branchExists };
}

export function provisionAntigravityWorktree({
  canonicalRoot, claim, ownerPid = process.pid, runGitImpl = runGit,
} = {}) {
  if (!canonicalRoot || !claim?.worktree_path || !claim?.execution_branch || !claim?.canonical_head_at_claim) {
    throw new Error('Antigravity worktree claim is incomplete');
  }
  const worktreePath = resolve(claim.worktree_path);
  const branch = claim.execution_branch;
  const baseCommit = claim.canonical_head_at_claim;
  const reconciled = reconcileExistingScaffold({ canonicalRoot, worktreePath, branch, baseCommit, runGitImpl });
  if (!reconciled.reused) {
    mkdirSync(dirname(worktreePath), { recursive: true });
    const add = runGitImpl(canonicalRoot, reconciled.branchExists
      ? ['worktree', 'add', worktreePath, branch]
      : ['worktree', 'add', '-b', branch, worktreePath, baseCommit],
      { timeout: ANTIGRAVITY_WORKTREE_ADD_TIMEOUT_MS });
    if (!add.ok) throw gitError('git worktree add failed', add);
  }

  const actualHead = runGitImpl(worktreePath, ['rev-parse', '--verify', 'HEAD']);
  const actualGitDir = runGitImpl(worktreePath, ['rev-parse', '--absolute-git-dir']);
  if (!actualHead.ok || actualHead.stdout !== claim.canonical_head_at_claim || !actualGitDir.ok) {
    throw new Error('Provisioned Antigravity worktree did not preserve the frozen base or distinct git directory');
  }
  const marker = {
    schemaVersion: 1,
    ownerPid,
    ownerProcessStartedAt: processStartIdentity(ownerPid),
    queueRowId: Number(claim.queue_row_id),
    sessionId: claim.session_id,
    project: claim.slug,
    runner: 'antigravity',
    baseCommit: claim.canonical_head_at_claim,
    executionBranch: claim.execution_branch,
    worktreePath,
    createdAt: claim.created_at || new Date().toISOString(),
  };
  writeFileSync(join(worktreePath, OWNER_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return { worktreePath, marker, gitDir: actualGitDir.stdout };
}

async function pathExistsAsync(path) {
  try {
    await accessAsync(path);
    return true;
  } catch {
    return false;
  }
}

async function worktreeIsRegisteredAsync(canonicalRoot, worktreePath, runGitImpl) {
  const listed = await runGitImpl(canonicalRoot, ['worktree', 'list', '--porcelain'], { timeout: 15_000 });
  if (!listed.ok) return false;
  const normalize = value => {
    const slashed = resolve(value).replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const target = normalize(worktreePath);
  return listed.stdout.split(/\r?\n/).some(line => line.startsWith('worktree ')
    && normalize(line.slice('worktree '.length).trim()) === target);
}

async function reconcileExistingScaffoldAsync({ canonicalRoot, worktreePath, branch, baseCommit, runGitImpl }) {
  const branchHead = await runGitImpl(canonicalRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], { timeout: 10_000 });
  const branchExists = branchHead.ok && /^[0-9a-f]{40}$/i.test(branchHead.stdout);
  if (branchExists && branchHead.stdout !== baseCommit) {
    const ahead = await runGitImpl(canonicalRoot, ['rev-list', `${baseCommit}..${branchHead.stdout}`], { timeout: 15_000 });
    const commits = ahead.ok ? ahead.stdout.split(/\r?\n/).filter(Boolean) : [branchHead.stdout];
    throw preservedScaffoldError(worktreePath, `branch ${branch} is at ${branchHead.stdout}, ${commits.length} commit(s) beyond the frozen base ${baseCommit}: ${commits.slice(0, 10).join(', ')}`);
  }
  if (!await pathExistsAsync(worktreePath)) {
    if (branchExists) await runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  }

  const discardCorruptScaffoldAsync = async () => {
    assertNotCanonicalTree(worktreePath, canonicalRoot, { operation: 'antigravity-corrupt-scaffold-cleanup-async' });
    await rmAsync(worktreePath, { recursive: true, force: true, maxRetries: 3 });
    await runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  };

  if (!await worktreeIsRegisteredAsync(canonicalRoot, worktreePath, runGitImpl)) {
    let leftovers;
    try {
      leftovers = (await readdirAsync(worktreePath)).filter(name => name !== OWNER_MARKER);
    } catch (error) {
      throw preservedScaffoldError(worktreePath, `path could not be inspected: ${error?.message || error}`);
    }
    if (leftovers.length) {
      throw preservedScaffoldError(worktreePath, `path is not a registered worktree of ${canonicalRoot} and holds ${leftovers.length} unattributable entr${leftovers.length === 1 ? 'y' : 'ies'}: ${leftovers.slice(0, 10).join(', ')}`);
    }
    assertNotCanonicalTree(worktreePath, canonicalRoot, { operation: 'antigravity-stale-scaffold-cleanup-async' });
    await rmAsync(worktreePath, { recursive: true, force: true, maxRetries: 3 });
    await runGitImpl(canonicalRoot, ['worktree', 'prune'], { timeout: 15_000 });
    return { reused: false, branchExists };
  }

  // Verify worktree index exists and HEAD is checked out
  const gitDirRes = await runGitImpl(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
  const indexPath = gitDirRes.ok && gitDirRes.stdout ? join(gitDirRes.stdout.trim(), 'index') : null;
  const indexExists = indexPath && (await pathExistsAsync(indexPath));

  if (!indexExists) {
    return discardCorruptScaffoldAsync();
  }

  const head = await runGitImpl(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
  if (!head.ok || head.stdout !== baseCommit) {
    return discardCorruptScaffoldAsync();
  }
  const checkedOut = await runGitImpl(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10_000 });
  if (!checkedOut.ok || checkedOut.stdout !== branch) {
    return discardCorruptScaffoldAsync();
  }
  const dirty = await runGitImpl(worktreePath, ['status', '--porcelain', '--untracked-files=no'], { timeout: 30_000 });
  if (!dirty.ok) {
    return discardCorruptScaffoldAsync();
  }
  if (dirty.stdout) {
    throw preservedScaffoldError(worktreePath, `worktree has uncommitted tracked changes: ${dirty.stdout.split(/\r?\n/).filter(Boolean).slice(0, 10).join('; ')}`);
  }
  return { reused: true, branchExists };
}

/**
 * Launch-path Antigravity provisioning. Git runs in the shared worker pool,
 * whose repository lanes serialize only the affected repo; filesystem work is
 * promise-based so Electron's server loop remains responsive.
 */
export async function provisionAntigravityWorktreeAsync({
  canonicalRoot, claim, ownerPid = process.pid, runGitImpl = runGitAsync,
} = {}) {
  if (!canonicalRoot || !claim?.worktree_path || !claim?.execution_branch || !claim?.canonical_head_at_claim) {
    throw new Error('Antigravity worktree claim is incomplete');
  }
  const worktreePath = resolve(claim.worktree_path);
  const branch = claim.execution_branch;
  const baseCommit = claim.canonical_head_at_claim;
  const reconciled = await reconcileExistingScaffoldAsync({ canonicalRoot, worktreePath, branch, baseCommit, runGitImpl });
  if (!reconciled.reused) {
    await mkdirAsync(dirname(worktreePath), { recursive: true });
    const add = await runGitImpl(canonicalRoot, reconciled.branchExists
      ? ['worktree', 'add', worktreePath, branch]
      : ['worktree', 'add', '-b', branch, worktreePath, baseCommit],
      { timeout: ANTIGRAVITY_WORKTREE_ADD_TIMEOUT_MS });
    if (!add.ok) throw gitError('git worktree add failed', add);
  }

  const [actualHead, actualGitDir, ownerProcessStartedAt] = await Promise.all([
    runGitImpl(worktreePath, ['rev-parse', '--verify', 'HEAD']),
    runGitImpl(worktreePath, ['rev-parse', '--absolute-git-dir']),
    processStartIdentityAsync(ownerPid),
  ]);
  if (!actualHead.ok || actualHead.stdout !== claim.canonical_head_at_claim || !actualGitDir.ok) {
    throw new Error('Provisioned Antigravity worktree did not preserve the frozen base or distinct git directory');
  }
  const marker = {
    schemaVersion: 1,
    ownerPid,
    ownerProcessStartedAt,
    queueRowId: Number(claim.queue_row_id),
    sessionId: claim.session_id,
    project: claim.slug,
    runner: 'antigravity',
    baseCommit: claim.canonical_head_at_claim,
    executionBranch: claim.execution_branch,
    worktreePath,
    createdAt: claim.created_at || new Date().toISOString(),
  };
  await writeFileAsync(join(worktreePath, OWNER_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return { worktreePath, marker, gitDir: actualGitDir.stdout };
}

function integrationBranchFor(slug) {
  return `orbit/agy-integration/${safeSegment(slug, 'project')}`;
}

/**
 * #7577 — the canonical ref this run's work must land on.
 *
 * The run tree is a worktree of the canonical repository, so the ref to advance
 * is the one the canonical checkout is attached to. A detached canonical
 * checkout has no branch to land on and is reported as such rather than guessed
 * at.
 */
async function canonicalLandingRef(canonicalRoot, runGitImpl = runGitAsync) {
  const head = await runGitImpl(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = head.ok ? String(head.stdout || '').trim() : '';
  if (!branch) return { ok: false, reason: 'canonical checkout is not attached to a branch' };
  const tip = await runGitImpl(canonicalRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  const commit = String(tip.stdout || '').trim().toLowerCase();
  if (!tip.ok || !/^[0-9a-f]{40,64}$/.test(commit)) {
    return { ok: false, reason: `canonical branch ${branch} could not be resolved` };
  }
  return { ok: true, ref: `refs/heads/${branch}`, branch, tip: commit };
}

async function acquireIntegrationLock(lockPath, { timeoutMs = 60_000, pollMs = 50 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, processStartedAt: processStartIdentity(), createdAt: new Date().toISOString() })}\n`);
      return () => { try { closeSync(fd); } catch { /* ignore */ } try { rmSync(lockPath, { force: true }); } catch { /* ignore */ } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
        const ownerIdentity = await verifyProcessIdentity({
          pid: owner.pid,
          expectedStartedAt: owner.processStartedAt,
        });
        if (ownerIdentity === PROCESS_IDENTITY_RESULTS.DEAD || ownerIdentity === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // A malformed or concurrently-created lock is not proof of staleness.
        // Leave it alone and retry until the bounded deadline.
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, pollMs));
    }
  }
  throw new Error('Timed out waiting for serialized Antigravity integration lock');
}

/**
 * #7577 — the row's own integration identity, written where the integration is
 * proven, not left NULL for a settlement to guess at.
 *
 * `integrateAntigravityRun` proved containment on the serialized integration
 * branch and recorded it only on `runner_launch_claims`; the prompts row kept
 * `integrated_commit_hash` and `integration_push_state` NULL, so
 * `applyDerivedRunTruth` (which needs `integrated_commit_hash` before it can
 * derive a push state) and the settlement's completion facts could not see that
 * the work WAS integrated. Every other isolated runner writes these same fields
 * from `integrateRunCommitTransaction`.
 *
 * COALESCE-only: an existing fact is never overwritten by a later integration,
 * and the write is skipped with a reason when the fixture row has no such
 * column rather than throwing away a proven integration.
 */
function recordIntegratedRunFacts(db, claim, {
  runHead,
  integrationCommit,
  integrationBranch,
  canonicalLanded = false,
  integratedAt = new Date().toISOString(),
} = {}) {
  if (!db?.prepare || !claim?.queue_row_id) return { ok: false, reason: 'missing-row-identity' };
  let columns;
  try {
    columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
  } catch (error) {
    return { ok: false, reason: `prompts columns unreadable: ${error?.message || error}` };
  }
  const required = ['run_commit_hash', 'integrated_commit_hash', 'integration_method', 'integrated_at', 'integration_push_state'];
  if (!required.every(name => columns.has(name))) return { ok: false, reason: 'integration columns absent' };
  // `integrated_commit_hash` means "this commit is on the canonical branch"
  // everywhere the rest of Orbit reads it (run truth, push state derivation,
  // settlement). Recording it before the canonical advance would make the whole
  // settlement arc read an integration that has not happened yet.
  if (canonicalLanded !== true) {
    if (!columns.has('run_commit_hash')) return { ok: false, reason: 'integration columns absent' };
    db.prepare('UPDATE prompts SET run_commit_hash = COALESCE(run_commit_hash, ?) WHERE id = ?')
      .run(runHead, Number(claim.queue_row_id));
    return { ok: false, reason: 'canonical landing not proven; integrated_commit_hash left unset' };
  }
  const assignments = [
    'run_commit_hash = COALESCE(run_commit_hash, ?)',
    'integrated_commit_hash = COALESCE(integrated_commit_hash, ?)',
    "integration_method = COALESCE(integration_method, 'merge')",
    'integrated_at = COALESCE(integrated_at, ?)',
    "integration_push_state = COALESCE(integration_push_state, 'integrated-awaiting-push')",
  ];
  const values = [runHead, integrationCommit, integratedAt];
  if (columns.has('integration_base_hash')) {
    assignments.push('integration_base_hash = COALESCE(integration_base_hash, ?)');
    values.push(claim.canonical_head_at_claim || null);
  }
  try {
    db.prepare(`UPDATE prompts SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...values, Number(claim.queue_row_id));
  } catch (error) {
    return { ok: false, reason: `integration facts not recorded: ${error?.message || error}` };
  }
  return { ok: true, integrationBranch };
}

export async function integrateAntigravityRun({
  db,
  canonicalRoot,
  claim,
  promptNumber = null,
  description = 'Antigravity isolated run',
  completionLogRelativePath = 'COMPLETION_LOG.archive.md',
  integrationRoot = ANTIGRAVITY_RUN_SANDBOX_ROOT,
} = {}) {
  if (!db || !canonicalRoot || !claim?.worktree_path) throw new Error('Antigravity integration metadata is incomplete');
  const integrationBranch = integrationBranchFor(claim.slug);
  const safeSlug = safeSegment(claim.slug, 'project');
  const lockPath = join(integrationRoot, safeSlug, '.integration.lock');
  const release = await acquireIntegrationLock(lockPath);
  let integrationWorktree = null;
  try {
    transitionAntigravityClaim(db, claim.queue_row_id,
      [ANTIGRAVITY_CLAIM_STATES.RUNNING, ANTIGRAVITY_CLAIM_STATES.PROVISIONING],
      ANTIGRAVITY_CLAIM_STATES.INTEGRATING, { integrationBranch });

    const runHeadResult = await runGitAsync(claim.worktree_path, ['rev-parse', '--verify', 'HEAD']);
    if (!runHeadResult.ok) throw gitError('could not read Antigravity run HEAD', runHeadResult);
    const runHead = runHeadResult.stdout;
    if (runHead === claim.canonical_head_at_claim) {
      transitionAntigravityClaim(db, claim.queue_row_id, ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
        ANTIGRAVITY_CLAIM_STATES.FAILED, { cleanupError: 'run produced no commit' });
      return { ok: false, state: 'no_commit', runHead, integrationBranch, error: 'Antigravity run produced no commit' };
    }
    const lineage = await runGitAsync(claim.worktree_path, ['merge-base', '--is-ancestor', claim.canonical_head_at_claim, runHead]);
    if (!lineage.ok) throw new Error('Antigravity run HEAD is not descended from canonicalHeadAtClaim');

    const branchExists = await runGitAsync(canonicalRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${integrationBranch}`]);
    if (!branchExists.ok) {
      const create = await runGitAsync(canonicalRoot, ['branch', integrationBranch, claim.canonical_head_at_claim]);
      if (!create.ok) throw gitError('could not create Antigravity integration branch', create);
    }

    integrationWorktree = join(integrationRoot, safeSlug, `.integrate-q${claim.queue_row_id}-${safeSegment(claim.run_token).slice(0, 8)}`);
    if (existsSync(integrationWorktree)) throw new Error(`Integration worktree collision: ${integrationWorktree}`);
    const add = await runGitAsync(canonicalRoot, ['worktree', 'add', integrationWorktree, integrationBranch]);
    if (!add.ok) throw gitError('could not create integration worktree', add);

    const subject = `[Orbit] Prompt #${promptNumber || claim.queue_row_id} — ${String(description || 'Antigravity isolated run').slice(0, 72)}`;
    // #7577 — the merge must include the CURRENT canonical tip, not only the
    // frozen base the run started from. The publisher's pre-integration safety
    // gate requires the attributed commit to be reachable from the local
    // canonical ref in the publish worktree
    // (src/auto-push-divergence-recovery.js safetyGate
    // 'attributed-commit-reachable'), and a merge built only on the frozen base
    // is not a descendant of a canonical tip other runners have since moved.
    // Merging the live tip in first keeps the canonical advance below a
    // fast-forward of the tip observed here.
    const landing = await canonicalLandingRef(canonicalRoot);
    if (!landing.ok) {
      transitionAntigravityClaim(db, claim.queue_row_id, ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
        ANTIGRAVITY_CLAIM_STATES.FAILED, { cleanupError: landing.reason });
      return { ok: false, state: 'failed', runHead, integrationBranch, error: landing.reason };
    }
    if (landing.tip !== claim.canonical_head_at_claim) {
      const canonicalMerge = await runGitAsync(integrationWorktree, ['merge', '--no-ff', '--no-commit', landing.tip]);
      if (!canonicalMerge.ok) {
        await runGitAsync(integrationWorktree, ['merge', '--abort']);
        transitionAntigravityClaim(db, claim.queue_row_id, ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
          ANTIGRAVITY_CLAIM_STATES.CONFLICT, {
            integrationBranch,
            cleanupError: canonicalMerge.stderr || canonicalMerge.stdout || 'canonical merge conflict',
          });
        return {
          ok: false,
          state: 'conflict',
          runHead,
          integrationBranch,
          error: canonicalMerge.stderr || canonicalMerge.stdout || 'Cannot merge the current canonical tip into the run integration',
        };
      }
    }
    const merge = await runGitAsync(integrationWorktree, ['merge', '--no-ff', '--no-commit', claim.execution_branch]);
    if (!merge.ok) {
      await runGitAsync(integrationWorktree, ['merge', '--abort']);
      transitionAntigravityClaim(db, claim.queue_row_id, ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
        ANTIGRAVITY_CLAIM_STATES.CONFLICT, { integrationBranch, cleanupError: merge.stderr || merge.stdout || 'merge conflict' });
      return { ok: false, state: 'conflict', runHead, integrationBranch, error: merge.stderr || merge.stdout || 'Integration conflict' };
    }
    const runId = db.prepare('SELECT * FROM prompts WHERE id = ?').get(claim.queue_row_id)?.launch_attempt_id;
    const commit = await runGitAsync(integrationWorktree, ['commit', '-m', subject, ...runTrailerArgs(runId)]);
    if (!commit.ok) throw gitError('could not commit serialized Antigravity integration', commit);
    const integrationCommitResult = await runGitAsync(integrationWorktree, ['rev-parse', '--verify', 'HEAD']);
    const contains = await runGitAsync(integrationWorktree, ['merge-base', '--is-ancestor', runHead, 'HEAD']);
    if (!integrationCommitResult.ok || !contains.ok) throw new Error('Integration branch does not contain the attributed Antigravity run commit');
    // Agent-written completion artifacts stay inside the run worktree. Only now,
    // after containment on the serialized integration branch is proven, register
    // the completion in that branch. Never write the canonical checkout's log.
    if (completionLogRelativePath) {
      const relativeLog = String(completionLogRelativePath).replace(/\\/g, '/').replace(/^\/+/, '');
      if (relativeLog && !relativeLog.split('/').includes('..')) {
        const registrationPath = join(integrationWorktree, ...relativeLog.split('/'));
        let current = '';
        try { current = readFileSync(registrationPath, 'utf8'); } catch { /* create below */ }
        const queueMarker = `**Queue Row ID:** q${claim.queue_row_id}`;
        if (!current.includes(queueMarker)) {
          const changed = await runGitAsync(claim.worktree_path, ['diff', '--name-only', `${claim.canonical_head_at_claim}..${runHead}`]);
          const files = changed.ok ? changed.stdout.split(/\r?\n/).filter(Boolean).join(', ') : 'unknown';
          const entry = [
            `## PROMPT #${promptNumber || claim.queue_row_id} — ${String(description || 'Antigravity isolated run').slice(0, 100)}`,
            '**Status:** ✅ Shipped',
            `**Date:** ${new Date().toISOString()}`,
            `**Commit:** ${integrationCommitResult.stdout}`,
            `**Files changed:** ${files || 'none'}`,
            queueMarker,
            '**Runner:** antigravity',
            '**Model:** antigravity',
            '**Tokens:** unknown',
            `**Notes:** Isolated run ${runHead.slice(0, 12)} registered only after serialized integration on ${integrationBranch}.`,
            '',
            '---',
            '',
          ].join('\n');
          mkdirSync(dirname(registrationPath), { recursive: true });
          writeFileSync(registrationPath, `${entry}${current}`, 'utf8');
          const addLog = await runGitAsync(integrationWorktree, ['add', '--', relativeLog]);
          if (!addLog.ok) throw gitError('could not stage integrated completion registration', addLog);
          const commitLog = await runGitAsync(integrationWorktree, ['commit', '-m', `[Orbit] Prompt #${promptNumber || claim.queue_row_id} — register integrated completion`]);
          if (!commitLog.ok) throw gitError('could not commit integrated completion registration', commitLog);
        }
      }
    }
    let rowFacts = recordIntegratedRunFacts(db, claim, {
      runHead,
      integrationCommit: integrationCommitResult.stdout,
      integrationBranch,
      canonicalLanded: false,
    });
    // #7577 — land the integrated work on the canonical ref through the
    // existing canonical publication authority (CAS + fast-forward of the
    // attached checkout + overlay guard). This is the step every other
    // isolated runner already performs inside integrateRunCommitTransaction;
    // without it the run's commit existed only on the serialization branch and
    // no publication could ever satisfy its pre-integration safety gate.
    let canonicalLanding = { ok: false, reason: 'not attempted' };
    try {
      canonicalLanding = await publishCanonicalCommit({
        projectRoot: canonicalRoot,
        canonicalRef: landing.ref,
        newCommit: integrationCommitResult.stdout,
        expectedOldCommit: landing.tip,
        caller: 'antigravity-isolation:integrateAntigravityRun',
        runGit: runGitAsync,
      });
    } catch (landingError) {
      canonicalLanding = { ok: false, reason: landingError?.message || String(landingError) };
    }
    if (canonicalLanding?.ok === true) {
      // Only now is the integration commit an integrated commit in the sense the
      // row's own columns mean: reachable from the canonical branch.
      rowFacts = recordIntegratedRunFacts(db, claim, {
        runHead,
        integrationCommit: integrationCommitResult.stdout,
        integrationBranch,
        canonicalLanded: true,
      });
    }
    transitionAntigravityClaim(db, claim.queue_row_id, ANTIGRAVITY_CLAIM_STATES.INTEGRATING,
      ANTIGRAVITY_CLAIM_STATES.COMPLETE, { integrationBranch, integrationCommit: integrationCommitResult.stdout });
    // The integration itself is proven above; a row that could not carry the
    // fact is a recorded concern reported to the caller, never a reason to
    // un-integrate it.
    return {
      ok: true,
      state: 'integrated',
      runHead,
      integrationBranch,
      integrationCommit: integrationCommitResult.stdout,
      rowFacts,
      canonicalLanding,
    };
  } finally {
    if (integrationWorktree) {
      await removeOwnedWorktree({
        projectRoot: canonicalRoot,
        worktreePath: integrationWorktree,
        force: true, // disposable integration scratch tree; never user-authored work
        ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
        runGit: runGitAsync,
      });
    }
    release();
  }
}

export async function cleanupAntigravityWorktree({
  db,
  canonicalRoot,
  claim,
  terminalState = ANTIGRAVITY_CLAIM_STATES.FAILED,
  attempts = 5,
  initialBackoffMs = 50,
  verifiedOwnerIdentity = null,
} = {}) {
  if (!claim?.worktree_path) return { ok: true, removed: false };
  const queueRow = db.prepare('SELECT status FROM prompts WHERE id = ?').get(Number(claim.queue_row_id));
  const removal = await removeOwnedWorktree({
    projectRoot: canonicalRoot,
    worktreePath: claim.worktree_path,
    force: true, // isolated run tree is preserved by its execution branch before cleanup
    ownership: {
      rowActive: ACTIVE_QUEUE_STATE_SET.has(String(queueRow?.status || '')),
      rowState: queueRow?.status || claim.state || null,
      ownerPid: claim.owner_pid,
      ownerProcessStartedAt: claim.owner_process_started_at,
      ownerRegistrationToken: claim.run_token,
    },
    attempts,
    initialBackoffMs,
    runGit: runGitAsync,
    ...(verifiedOwnerIdentity ? { verifyOwner: () => verifiedOwnerIdentity } : {}),
  });
  if (removal.ok) {
    const current = getAntigravityRunClaim(db, claim.queue_row_id);
    if (current && ANTIGRAVITY_ACTIVE_CLAIM_STATES.includes(current.state)) {
      transitionAntigravityClaim(db, claim.queue_row_id, current.state, terminalState);
    }
    if ((current?.state === ANTIGRAVITY_CLAIM_STATES.COMPLETE || terminalState === ANTIGRAVITY_CLAIM_STATES.COMPLETE)
        && claim.execution_branch) {
      const integrationBranch = current?.integration_branch || claim.integration_branch;
      const contained = integrationBranch
        ? await runGitAsync(canonicalRoot, ['merge-base', '--is-ancestor', claim.execution_branch, integrationBranch], { timeout: 10_000 })
        : { ok: false };
      if (contained.ok) await runGitAsync(canonicalRoot, ['update-ref', '-d', `refs/heads/${claim.execution_branch}`], { timeout: 10_000 });
    }
    return { ok: true, removed: removal.removed };
  }
  const lastError = removal.error || removal.reason;
  const current = getAntigravityRunClaim(db, claim.queue_row_id);
  if (current) transitionAntigravityClaim(db, claim.queue_row_id, current.state,
    ANTIGRAVITY_CLAIM_STATES.CLEANUP_PENDING, { cleanupError: lastError });
  return { ...removal, cleanupPending: true, error: lastError };
}

export async function reapAntigravityRunWorktrees({
  db,
  projectRoots = {},
  now = Date.now(),
  minAgeMs = ANTIGRAVITY_REAPER_MIN_AGE_MS,
  verifyOwner = verifyProcessIdentity,
  ownerIsLive = null,
} = {}) {
  ensureAntigravityIsolationSchema(db);
  const claims = db.prepare(`
    SELECT c.*, p.status AS queue_status
      FROM runner_launch_claims c
      LEFT JOIN prompts p ON p.id = c.queue_row_id
     WHERE c.state IN (${ACTIVE_SQL})
  `).all(...ANTIGRAVITY_ACTIVE_CLAIM_STATES);
  const reaped = [];
  const skippedLive = [];
  const deferred = [];
  for (const claim of claims) {
    const age = now - Date.parse(claim.updated_at || claim.created_at || 0);
    const ownerIdentity = ownerIsLive
      ? (await ownerIsLive(claim.owner_pid, claim.owner_process_started_at)
        ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
        : PROCESS_IDENTITY_RESULTS.DEAD)
      : await verifyOwner({
        pid: claim.owner_pid,
        expectedStartedAt: claim.owner_process_started_at,
        expectedRegistrationToken: claim.run_token,
      });
    if (ownerIdentity !== PROCESS_IDENTITY_RESULTS.DEAD && ownerIdentity !== PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      skippedLive.push(claim.queue_row_id);
      continue;
    }
    if (age < minAgeMs || ACTIVE_QUEUE_STATE_SET.has(String(claim.queue_status || ''))) { deferred.push(claim.queue_row_id); continue; }
    const canonicalRoot = projectRoots[claim.slug];
    if (!canonicalRoot) { deferred.push(claim.queue_row_id); continue; }
    const listed = await runGitAsync(canonicalRoot, ['worktree', 'list', '--porcelain']);
    if (!listed.ok || !listed.stdout.replace(/\\/g, '/').includes(resolve(claim.worktree_path).replace(/\\/g, '/'))) {
      transitionAntigravityClaim(db, claim.queue_row_id, claim.state, ANTIGRAVITY_CLAIM_STATES.FAILED,
        { cleanupError: 'stale claim had no registered worktree' });
      reaped.push(claim.queue_row_id);
      continue;
    }
    const result = await cleanupAntigravityWorktree({
      db,
      canonicalRoot,
      claim,
      terminalState: ANTIGRAVITY_CLAIM_STATES.FAILED,
      verifiedOwnerIdentity: ownerIdentity,
    });
    if (result.ok) reaped.push(claim.queue_row_id); else deferred.push(claim.queue_row_id);
  }
  return { reaped, skippedLive, deferred };
}
