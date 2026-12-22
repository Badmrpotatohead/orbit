// ============================================================
// Orbit — File Lock System (#2293a)
// ============================================================
// Locked files are project-scoped paths / globs that queued prompts
// must not modify. Enforcement is two-layered:
//
//   1. Preamble injection — lock constraints are written into every
//      prompt's preamble so agents self-enforce (advisory, model-dependent).
//      See src/prompt-preamble.js buildFileLockSection().
//
//   2. Post-execution diff check — after a prompt commits, Orbit diffs the
//      commit against the lock list and REJECTS the completion if any
//      locked file was modified (verifiable, model-independent).
//      See checkFileLockViolations() below.
//
// Storage: ~/.orbit/file-locks.json — a flat array of lock objects.
// Locks are cached in memory; the cache is invalidated on every write.
//
// Glob matching is intentionally self-contained — minimatch is only
// present in node_modules as a transitive dependency of devDependencies
// (top-level v10 via tailwindcss / electron-builder) and would be pruned
// from the packaged Electron build, so importing it would crash in
// production. A small matcher tuned for the three supported pattern
// shapes (exact path, glob, basename) avoids that risk and adds no
// new dependency.

import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { fileLocksPath } from './paths.js';
import { runGitJob } from './git-executor.js';

// In-memory cache of the full lock list. `null` means "not yet loaded".
let _cache = null;
let _buildOwnerActiveResolver = null;

export function setFileLockBuildOwnerActiveResolver(resolver) {
  _buildOwnerActiveResolver = typeof resolver === 'function' ? resolver : null;
}

// ── Disk I/O ─────────────────────────────────────────────────

function _readFromDisk() {
  if (!existsSync(fileLocksPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(fileLocksPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    // Defensive: keep only well-formed entries.
    return parsed.filter(
      (l) => l && typeof l === 'object' && typeof l.id === 'string' &&
        typeof l.project === 'string' && typeof l.pattern === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * Atomic write — temp file + rename. Mirrors the temp+rename pattern used by
 * writeFileAtomic() in src/handoff.js. Updates the in-memory cache.
 */
// Mutation listener for the /status semantic revision: fileLocks counts appear
// in the /status payload, and every lock create/release funnels through
// _writeToDisk. DI'd, never throws — mirrors the #3507 listener convention.
let _fileLocksMutationListener = null;
export function setFileLocksMutationListener(fn) {
  _fileLocksMutationListener = typeof fn === 'function' ? fn : null;
}

function _writeToDisk(locks) {
  const tmp = `${fileLocksPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(locks, null, 2), 'utf8');
    renameSync(tmp, fileLocksPath);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
  _cache = locks.slice();
  if (_fileLocksMutationListener) {
    try { _fileLocksMutationListener(); } catch { /* never throw from a mutation path */ }
  }
}

/** Drop the in-memory cache so the next read re-loads from disk. */
export function invalidateFileLocksCache() {
  _cache = null;
  if (_fileLocksMutationListener) {
    try { _fileLocksMutationListener(); } catch { /* never throw from a mutation path */ }
  }
}

/**
 * Load the file-lock list. Cached in memory after the first read.
 * @param {string} [projectSlug] — if given, only locks for that project.
 * @returns {Array<object>} array of lock objects (a fresh copy)
 */
export function loadFileLocks(projectSlug) {
  if (_cache === null) _cache = _readFromDisk();
  const all = _cache.slice();
  if (projectSlug) return all.filter((l) => l.project === projectSlug);
  return all;
}

/** Eagerly load locks into the cache. Called once at server startup. */
export function primeFileLocksCache() {
  if (_cache === null) _cache = _readFromDisk();
  return _cache.length;
}

// ── Glob matching ────────────────────────────────────────────

const _norm = (s) => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '');
const _hasGlob = (s) => /[*?]/.test(s);

/**
 * Convert a glob pattern to an anchored RegExp.
 *   *   → matches anything except a path separator
 *   **  → matches anything including path separators
 *   ?   → matches a single non-separator character
 */
function _globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++; // consume the slash after ** so `**/x` also matches `x`
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * True if a repo-relative file path matches a lock pattern. Supports:
 *   - exact relative path:  src/dashboard.html
 *   - glob:                 src/modules/*.js, **\/*.html
 *   - basename:             dashboard.html (matches anywhere in the tree)
 *
 * @param {string} file    repo-relative path (any separator)
 * @param {string} pattern lock pattern
 * @returns {boolean}
 */
export function matchLockPattern(file, pattern) {
  if (!file || !pattern) return false;
  const f = _norm(file);
  const p = _norm(pattern);
  if (!f || !p) return false;
  if (f === p) return true;

  const fileBase = basename(f);
  if (_hasGlob(p)) {
    const rx = _globToRegExp(p);
    if (rx.test(f)) return true;
    if (rx.test(fileBase)) return true;       // glob basename, e.g. *.html
    return false;
  }
  // Plain pattern with no slash → basename match anywhere in the tree.
  if (!p.includes('/') && fileBase === p) return true;
  return false;
}

// ── CRUD ─────────────────────────────────────────────────────

/**
 * Create a new file lock. Persisted atomically.
 * @param {{project:string, pattern:string, reason?:string, queueRowId?:number, ownerId?:string}} input
 * @returns {object} the created lock
 */
export function createFileLock({ project, pattern, reason, queueRowId, ownerId } = {}) {
  const proj = typeof project === 'string' ? project.trim() : '';
  const pat = typeof pattern === 'string' ? pattern.trim() : '';
  if (!proj) throw new Error('project is required');
  if (!pat) throw new Error('pattern is required');
  const lock = {
    id: `lock_${randomUUID()}`,
    project: proj,
    pattern: pat,
    reason: typeof reason === 'string' ? reason.trim() : '',
    createdAt: new Date().toISOString(),
  };
  // Store session reference so cleanup can find and release this lock when the
  // session exits, crashes, or is cancelled (#3358).
  if (queueRowId != null) lock.queueRowId = Number(queueRowId);
  if (typeof ownerId === 'string' && ownerId.trim()) lock.ownerId = ownerId.trim();
  const all = loadFileLocks();
  all.push(lock);
  _writeToDisk(all);
  return lock;
}

/**
 * Release all file locks associated with a specific queue row.
 * Called when the queue row's agent process exits by any means.
 * @param {number|string} queueRowId
 * @param {{ log?: Function }} [opts]
 * @returns {{ released: number, locks: Array<object> }}
 */
export function releaseFileLocksByQueueRow(queueRowId, { log } = {}) {
  if (queueRowId == null) return { released: 0, locks: [] };
  const id = Number(queueRowId);
  if (!Number.isFinite(id)) return { released: 0, locks: [] };
  const all = loadFileLocks();
  const matches = all.filter((l) => l.queueRowId === id);
  if (!matches.length) return { released: 0, locks: [] };
  const matchIds = new Set(matches.map((l) => l.id));
  _writeToDisk(all.filter((l) => !matchIds.has(l.id)));
  if (log) log(`[sandbox] Released ${matches.length} file lock(s) on session exit for queueRow=${id}`);
  return { released: matches.length, locks: matches };
}

/**
 * Release all locks held by an owner id. Used by Dispatch self-build locks so
 * the build runner can release only the lock it acquired.
 * @param {string} ownerId
 * @param {{ log?: Function }} [opts]
 * @returns {{ released: number, locks: Array<object> }}
 */
export function releaseFileLocksByOwner(ownerId, { log } = {}) {
  const owner = typeof ownerId === 'string' ? ownerId.trim() : '';
  if (!owner) return { released: 0, locks: [] };
  const all = loadFileLocks();
  const matches = all.filter((l) => l.ownerId === owner);
  if (!matches.length) return { released: 0, locks: [] };
  const matchIds = new Set(matches.map((l) => l.id));
  _writeToDisk(all.filter((l) => !matchIds.has(l.id)));
  if (log) log(`[file-locks] Released ${matches.length} file lock(s) for owner=${owner}`);
  return { released: matches.length, locks: matches };
}

/**
 * Detect and release stale file locks at startup or on a periodic sweep.
 *
 * - Locks with a queueRowId: released if isQueueRowActive returns false (session is dead).
 * - Locks with ownerId dispatch-build:*: released if isBuildOwnerActive returns false.
 * - Locks without a queueRowId: released if older than STALE_LOCK_AGE_MS (4 hours) — safety net.
 *
 * @param {{ isQueueRowActive?: (id:number) => boolean, isBuildOwnerActive?: (ownerId:string) => boolean, log?: Function }} [opts]
 * @returns {{ released: number }}
 */
export function releaseStaleFileLocks({ isQueueRowActive, isBuildOwnerActive, log } = {}) {
  const STALE_LOCK_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours
  const now = Date.now();
  const all = loadFileLocks();
  const toRelease = [];

  for (const lock of all) {
    if (lock.queueRowId != null) {
      const active = typeof isQueueRowActive === 'function' && isQueueRowActive(lock.queueRowId);
      if (!active) {
        toRelease.push(lock);
        if (log) log(`[startup] Released stale lock on '${lock.pattern}' (queueRow=${lock.queueRowId} is no longer active)`);
      }
    } else if (typeof lock.ownerId === 'string' && /^dispatch-build:/.test(lock.ownerId)) {
      const resolver = typeof isBuildOwnerActive === 'function' ? isBuildOwnerActive : _buildOwnerActiveResolver;
      const active = typeof resolver === 'function' ? resolver(lock.ownerId) : true;
      const age = now - new Date(lock.createdAt).getTime();
      if (!active || (typeof resolver !== 'function' && age > STALE_LOCK_AGE_MS)) {
        toRelease.push(lock);
        if (log) log(`[startup] Released stale lock on '${lock.pattern}' (owner=${lock.ownerId} is no longer active)`);
      }
    } else {
      const age = now - new Date(lock.createdAt).getTime();
      if (age > STALE_LOCK_AGE_MS) {
        toRelease.push(lock);
        if (log) log(`[startup] Released stale lock on '${lock.pattern}' (no session ref, age=${Math.round(age / 3_600_000)}h)`);
      }
    }
  }

  if (toRelease.length > 0) {
    const releaseIds = new Set(toRelease.map((l) => l.id));
    _writeToDisk(all.filter((l) => !releaseIds.has(l.id)));
  }
  return { released: toRelease.length };
}

/**
 * Release a single lock by id.
 * @param {string} id
 * @returns {{released:number, lock:object|null}}
 */
export function releaseFileLockById(id) {
  if (!id) return { released: 0, lock: null };
  const all = loadFileLocks();
  const lock = all.find((l) => l.id === id) || null;
  if (!lock) return { released: 0, lock: null };
  _writeToDisk(all.filter((l) => l.id !== id));
  return { released: 1, lock };
}

/**
 * Release locks. `id` takes precedence over `pattern` when both are given.
 * `pattern` matches the stored pattern string EXACTLY (not glob-expanded).
 * Releasing more than 5 locks at once via `pattern` requires `confirm:true`.
 *
 * @param {{project?:string, id?:string, pattern?:string, confirm?:boolean}} input
 * @returns {{released:number, locks:Array<object>, error?:string, wouldRelease?:Array<object>}}
 */
export function releaseFileLocks({ project, id, pattern, confirm } = {}) {
  if (id) {
    const r = releaseFileLockById(id);
    return { released: r.released, locks: r.lock ? [r.lock] : [] };
  }
  const pat = typeof pattern === 'string' ? pattern.trim() : '';
  if (!pat) return { released: 0, locks: [], error: 'Provide id or pattern.' };

  const all = loadFileLocks();
  const matches = all.filter(
    (l) => l.pattern === pat && (!project || l.project === project),
  );
  if (matches.length === 0) return { released: 0, locks: [] };
  if (matches.length > 5 && confirm !== true) {
    return {
      released: 0,
      locks: [],
      error: `Releasing ${matches.length} locks at once requires confirm:true.`,
      wouldRelease: matches,
    };
  }
  const matchIds = new Set(matches.map((l) => l.id));
  _writeToDisk(all.filter((l) => !matchIds.has(l.id)));
  return { released: matches.length, locks: matches };
}

// ── Status integration ───────────────────────────────────────

/**
 * Compact lock summary for orbit_status / project status payloads.
 * @param {string} [projectSlug]
 * @returns {{fileLocks:number, fileLocksDetail:Array<{id:string,pattern:string,reason:string}>}}
 */
export function getFileLocksStatus(projectSlug) {
  const locks = loadFileLocks(projectSlug);
  return {
    fileLocks: locks.length,
    fileLocksDetail: locks.map((l) => ({
      id: l.id,
      pattern: l.pattern,
      reason: l.reason || '',
    })),
  };
}

// ── Post-execution diff check (hard enforcement) ─────────────

/**
 * Diff a commit against the active lock list for a project.
 * Runs for every prompt completion that produced a commit.
 *
 * @param {string} projectSlug
 * @param {string} commitHash
 * @param {string} projectPath  absolute path to the git worktree
 * @returns {Array<{file:string, lock:object}>|null} violations, or null when none
 */
export async function checkFileLockViolations(projectSlug, commitHash, projectPath) {
  const locks = loadFileLocks(projectSlug);
  if (!locks.length) return null;
  if (!commitHash || !projectPath) return null;

  // Files changed in the commit.
  const result = await runGitJob({
    label: 'file-lock-violations', cwd: projectPath,
    args: ['diff-tree', '--no-commit-id', '-r', '--name-only', commitHash],
    scope: 'maintenance', priority: 5, resourceType: 'git', interactive: false,
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  if (result.status !== 0) return null; // git error — non-fatal, skip check

  const changedFiles = String(result.stdout || '').trim().split('\n').filter(Boolean);
  if (!changedFiles.length) return null;

  const violations = [];
  for (const lock of locks) {
    for (const file of changedFiles) {
      if (matchLockPattern(file, lock.pattern)) {
        violations.push({ file, lock });
      }
    }
  }
  return violations.length > 0 ? violations : null;
}

/**
 * Active locks whose pattern matches any path in `files`. Used for the
 * advisory approval-time warning against Memtrace preflight likelyFiles.
 *
 * @param {string} projectSlug
 * @param {Array<string>} files
 * @returns {Array<{file:string, lock:object}>}
 */
export function matchLocksAgainstFiles(projectSlug, files) {
  const locks = loadFileLocks(projectSlug);
  if (!locks.length || !Array.isArray(files) || !files.length) return [];
  const hits = [];
  for (const lock of locks) {
    for (const file of files) {
      if (matchLockPattern(file, lock.pattern)) hits.push({ file, lock });
    }
  }
  return hits;
}
