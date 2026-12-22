// ============================================================
// Orbit - PID File Lock for Claude Code Spawning
// ============================================================
// Ensures safe session management for Claude Code processes.
// Lock file: the canonical Orbit locks directory plus {sessionId}.pid
//
// Session IDs follow the pattern: {slug}--{suffix}
//   Queue sessions: {slug}--q{queueRowId}
//   Relay sessions: {slug}--r{relayPromptId}
//   Manual sessions: {slug}--m{counter}
//
// Multiple sessions per project are allowed (parallel CLI tabs).
// Queue and relay sessions are single-threaded together per project.
//
// Pure Node.js - zero Electron imports.
//
// Hardening (#3315, audit DELTA-HIGH-002/003/LOW-002):
//   - Acquisition is atomic: openSync(path, 'wx') (O_EXCL). No
//     check-then-write window, so two concurrent acquirers for the
//     same sessionId can never both win.
//   - Lock contents are signed with an HMAC-SHA256 over
//     pid + startedAt + sessionId, keyed by a per-install secret
//     (~/.orbit/lock-secret). A lock whose signature does not verify
//     is treated as stale regardless of the PID it claims - a local
//     process cannot force-steal or permanently block a session by
//     forging pid/startedAt. Legacy unsigned locks are likewise
//     treated as stale and reaped.
//   - Lock age is measured from the file's own mtime, never from the
//     self-reported startedAt.
//   - sessionId is sanitized (path separators and any character
//     outside [\w.-] stripped) before building the lock path.

import {
  readFileSync, unlinkSync, mkdirSync, readdirSync,
  openSync, closeSync, writeSync, statSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { orbitDir, locksDir, lockSecretPath } from './paths.js';
import { isPidAlive } from './pid-utils.js';

export const SESSION_SUFFIX_QUEUE = (id) => `--q${id}`;
export const SESSION_SUFFIX_RELAY = (id) => `--r${id}`;

const LOCK_TTL_MS = 60 * 60 * 1000;
// A lock file that exists but holds unparseable content is presumed to be
// mid-write by a concurrent acquirer for this long (measured from mtime)
// before it is treated as garbage and reaped.
const WRITE_GRACE_MS = 10 * 1000;

// ---------------------------------------------------------------------------
// Per-install HMAC secret
// ---------------------------------------------------------------------------

let _lockSecret = null;

function getLockSecret() {
  if (_lockSecret) return _lockSecret;
  mkdirSync(orbitDir, { recursive: true });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = readFileSync(lockSecretPath, 'utf8').trim();
      if (raw) {
        _lockSecret = Buffer.from(raw, 'utf8');
        return _lockSecret;
      }
      // Empty file - remove and regenerate below.
      try { unlinkSync(lockSecretPath); } catch { /* ignore */ }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const secret = randomBytes(32).toString('hex');
    try {
      const fd = openSync(lockSecretPath, 'wx', 0o600);
      try { writeSync(fd, secret, null, 'utf8'); } finally { closeSync(fd); }
      _lockSecret = Buffer.from(secret, 'utf8');
      return _lockSecret;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Another process created it concurrently - loop re-reads.
    }
  }

  throw new Error(`spawn-lock: could not initialize lock secret at ${lockSecretPath}`);
}

function signLock(pid, startedAt, sessionId) {
  return createHmac('sha256', getLockSecret())
    .update(`${pid}\n${startedAt}\n${sessionId}`)
    .digest('hex');
}

function verifyLockSig(lockData, sessionId) {
  if (typeof lockData.sig !== 'string' || !lockData.sig) return false;
  const expected = Buffer.from(signLock(lockData.pid, lockData.startedAt, sessionId), 'utf8');
  const actual = Buffer.from(lockData.sig, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Liveness check that cannot transiently report "dead" under load.
// isPidAlive shells out to tasklist, which can fail or time out when many
// processes probe at once - a false "dead" here would let a live lock be
// stolen. process.kill(pid, 0) is an in-process syscall and is authoritative
// for ESRCH/EPERM; tasklist remains the fallback for unexpected errors.
function lockPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'EPERM') return true;  // exists, owned by someone else
    if (err.code === 'ESRCH') return false; // no such process
    return isPidAlive(pid);
  }
}

// ---------------------------------------------------------------------------
// Lock file paths
// ---------------------------------------------------------------------------

function sanitizeSessionId(sessionId) {
  const raw = String(sessionId || '');
  if (/^[\w.-]+$/.test(raw)) return raw;
  const stripped = raw.replace(/[^\w.-]/g, '');
  if (!stripped) throw new TypeError(`spawn-lock: invalid sessionId "${raw}"`);
  return stripped;
}

function lockPath(sessionId) {
  return join(locksDir, `${sessionId}.pid`);
}

function inferLockSource(sessionId) {
  if (/--q[^\\/]+$/.test(sessionId)) return 'queue';
  if (/--r[^\\/]+$/.test(sessionId)) return 'relay';
  if (/--m[^\\/]+$/.test(sessionId)) return 'manual';
  return 'manual';
}

function inferPromptId(sessionId) {
  const match = sessionId.match(/--[qr]([^\\/]+)$/);
  return match ? match[1] : null;
}

function parseLockData(raw, sessionId) {
  const text = String(raw || '').trim();
  if (!text) return null;

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const pid = Number(parsed.pid);
      // Strictly positive integer only: pid 0 / negatives address process
      // groups in process.kill and must never reach the liveness check.
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        source: typeof parsed.source === 'string' ? parsed.source : inferLockSource(sessionId),
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
        promptId: parsed.promptId == null ? inferPromptId(sessionId) : String(parsed.promptId),
        sig: typeof parsed.sig === 'string' ? parsed.sig : null,
      };
    }
  } catch { /* not JSON - legacy bare-PID locks are unsigned, handled below */ }

  return null;
}

/**
 * Read and classify the lock at the given path.
 *
 * States:
 *   'missing'       - no lock file
 *   'live'          - signed, PID alive, mtime within TTL
 *   'stale'         - failed signature / dead PID / past TTL / garbage past grace
 *   'indeterminate' - unparseable content younger than the write grace window
 *                     (a concurrent acquirer is mid-write) - treat as held,
 *                     never reap
 *
 * @returns {{ state: string, data: object|null }}
 */
function inspectLock(path, sessionId, { isSessionRegistered = null } = {}) {
  let raw, mtimeMs;
  try {
    raw = readFileSync(path, 'utf8');
    mtimeMs = statSync(path).mtimeMs;
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'missing' : 'indeterminate', data: null, reason: err.code === 'ENOENT' ? 'missing' : err.code || 'read-failed', verified: false };
  }

  const data = parseLockData(raw, sessionId);
  if (!data) {
    const young = Date.now() - mtimeMs <= WRITE_GRACE_MS;
    return { state: young ? 'indeterminate' : 'stale', data: null, reason: young ? 'mid-write' : 'unparseable', verified: false };
  }

  if (!verifyLockSig(data, sessionId)) return { state: 'stale', data, reason: 'invalid-signature', verified: false };
  // A same-server PID is not independent liveness evidence. When the caller
  // can consult its live session registry, an otherwise-valid lock naming this
  // process but no registered session is debris from an interrupted launch.
  // Registry failures fail closed: uncertainty must never make a lock reapable.
  if (data.pid === process.pid && typeof isSessionRegistered === 'function') {
    let registered = true;
    try { registered = isSessionRegistered(sessionId, data) === true; } catch { /* preserve lock on registry failure */ }
    if (!registered) return { state: 'stale', data, reason: 'self-unregistered', verified: true };
  }
  if (!lockPidAlive(data.pid)) return { state: 'stale', data, reason: 'pid-dead', verified: true };
  if (Date.now() - mtimeMs > LOCK_TTL_MS) return { state: 'stale', data, reason: 'ttl-expired', verified: true };
  return { state: 'live', data, reason: 'live', verified: true };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Try to acquire a spawn lock for the given session.
 * Returns true if the lock was acquired, false if another live process holds it.
 *
 * Atomic: the lock file is created with O_EXCL, so concurrent calls for the
 * same sessionId resolve to exactly one winner.
 *
 * @param {string} sessionId - session identifier (e.g. "my-project--q5" or "my-project--m1")
 * @param {{ source?: string, promptId?: string|null, isSessionRegistered?: (sessionId: string, data: object) => boolean }} metadata - lock metadata and optional same-server registry probe
 * @returns {boolean}
 */
export function acquireLock(sessionId, metadata = {}) {
  const id = sanitizeSessionId(sessionId);
  mkdirSync(locksDir, { recursive: true });
  const finalPath = lockPath(id);

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    try {
      fd = openSync(finalPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const { state } = inspectLock(finalPath, id, metadata);
      if (state === 'live' || state === 'indeterminate') return false;
      // Stale or already gone - reap and retry the exclusive create.
      try { unlinkSync(finalPath); } catch { /* lost a race with another reaper */ }
      continue;
    }

    try {
      const pid = process.pid;
      const startedAt = new Date().toISOString();
      writeSync(fd, JSON.stringify({
        pid,
        source: metadata.source || inferLockSource(id),
        startedAt,
        promptId: metadata.promptId == null ? inferPromptId(id) : String(metadata.promptId),
        sig: signLock(pid, startedAt, id),
      }), null, 'utf8');
    } finally {
      closeSync(fd);
    }
    return true;
  }

  return false; // exhausted retries - another process kept winning the recreate race
}

/**
 * Release the spawn lock for the given session.
 * Safe to call even if the lock doesn't exist (ENOENT is swallowed).
 */
export function releaseLock(sessionId) {
  try {
    unlinkSync(lockPath(sanitizeSessionId(sessionId)));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Settle a lock owned by a spawn claim that never transferred ownership to a
 * registered process or in-process executor. Intended for the guarded spawn
 * wrapper's finally block, so both returned refusals and thrown setup failures
 * follow the same idempotent cleanup path.
 *
 * @param {{ sessionId?: string, spawned?: boolean, spawnLockTransferred?: boolean, spawnLockReleased?: boolean, retainLaunchOwnership?: boolean }} claim
 * @returns {boolean} true when this call released the claim's lock
 */
export function releaseUntransferredSpawnLock(claim) {
  if (!claim?.sessionId
      || claim.spawned === true
      || claim.spawnLockTransferred === true
      || claim.spawnLockReleased === true
      || claim.retainLaunchOwnership === true) {
    return false;
  }
  releaseLock(claim.sessionId);
  claim.spawnLockReleased = true;
  return true;
}

/**
 * Read the PID recorded in the lock file for the given session, or null if
 * there is no parseable lock. Uses the canonical {sessionId}.pid lock path —
 * the SAME key acquireLock writes — so the completion-integrity ORPHANED check
 * resolves a row's process via row→sessionId→{sessionId}.pid (never a per-slug
 * lock). Liveness is the caller's job (isPidAlive, pid-utils); this only reads
 * the recorded PID and does NOT classify staleness.
 *
 * @param {string} sessionId - session identifier (e.g. "my-project--q5")
 * @returns {number|null}
 */
export function readSessionPid(sessionId) {
  try {
    const id = sanitizeSessionId(sessionId);
    const raw = readFileSync(lockPath(id), 'utf8');
    const data = parseLockData(raw, id);
    return data?.pid ?? null;
  } catch {
    return null;
  }
}

/**
 * Inspect a session lock without reaping it.
 * Exposes only the signed lock metadata needed by recovery paths.
 *
 * @param {string} sessionId
 * @returns {{ state: string, reason: string, verified: boolean, data: object|null }}
 */
export function inspectSessionLock(sessionId, options = {}) {
  const id = sanitizeSessionId(sessionId);
  return inspectLock(lockPath(id), id, options);
}

/**
 * Check whether a live process holds the lock for the given session.
 *
 * @param {string} sessionId - session identifier
 * @returns {boolean}
 */
export function isLocked(sessionId, options = {}) {
  const id = sanitizeSessionId(sessionId);
  const { state } = inspectLock(lockPath(id), id, options);
  return state === 'live' || state === 'indeterminate';
}

/**
 * Get all active session IDs for a given project slug.
 * Scans lock files matching {slug}--*.pid and returns those with live, non-stale locks.
 *
 * @param {string} slug - project slug
 * @returns {string[]} - array of session IDs with live locks
 */
export function getActiveSessionsForSlug(slug) {
  mkdirSync(locksDir, { recursive: true });
  const prefix = `${slug}--`;
  const sessions = [];

  try {
    const files = readdirSync(locksDir);
    for (const f of files) {
      if (!f.startsWith(prefix) || !f.endsWith('.pid') || f.endsWith('.pid.tmp')) continue;
      const sessionId = f.slice(0, -4); // remove .pid
      const path = join(locksDir, f);
      const { state } = inspectLock(path, sessionId);
      if (state === 'live' || state === 'indeterminate') {
        sessions.push(sessionId);
      } else if (state === 'stale') {
        try { unlinkSync(path); } catch { /* ignore */ }
      }
    }
  } catch { /* no locks dir */ }

  return sessions;
}

/**
 * Get all active source records for a given project slug.
 *
 * @param {string} slug - project slug
 * @returns {{ sessionId: string, pid: number, source: string, startedAt: string, promptId: string|null }[]}
 */
export function getActiveSourcesForSlug(slug) {
  mkdirSync(locksDir, { recursive: true });
  const prefix = `${slug}--`;
  const sources = [];

  try {
    const files = readdirSync(locksDir);
    for (const f of files) {
      if (!f.startsWith(prefix) || !f.endsWith('.pid') || f.endsWith('.pid.tmp')) continue;
      const sessionId = f.slice(0, -4);
      const path = join(locksDir, f);
      const { state, data } = inspectLock(path, sessionId);
      if (state === 'live') {
        sources.push({
          sessionId,
          pid: data.pid,
          source: data.source,
          startedAt: data.startedAt,
          promptId: data.promptId,
        });
      } else if (state === 'stale') {
        try { unlinkSync(path); } catch { /* ignore */ }
      }
      // 'indeterminate' (mid-write) - no metadata to report yet; skip, never reap
    }
  } catch { /* no locks dir */ }

  return sources;
}

/**
 * Check if any queue- or relay-sourced agentic session is currently running for a slug.
 * Queue sessions have IDs matching {slug}--q{N}; relay sessions match {slug}--r{id}.
 *
 * @param {string} slug - project slug
 * @returns {boolean}
 */
export function hasActiveAgenticSession(slug) {
  const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const agenticSessionRe = new RegExp(`^${escapedSlug}--(?:q|r)[^\\/]+$`);
  return getActiveSessionsForSlug(slug).some(id => agenticSessionRe.test(id));
}

/**
 * @deprecated Use hasActiveAgenticSession so relay-originated sessions are counted too.
 */
export function hasActiveQueueSession(slug) {
  return hasActiveAgenticSession(slug);
}
