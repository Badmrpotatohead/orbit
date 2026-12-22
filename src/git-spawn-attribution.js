// ============================================================================
// Orbit — Git spawn attribution (#7617)
// ----------------------------------------------------------------------------
// This module answers one question and changes nothing: *for every Git process
// Orbit creates, which line of Orbit's own source asked for it, and was anyone
// else already asking the same question of the same ref?*
//
// It is deliberately NOT part of the Git path's logic. Nothing here caches,
// coalesces, throttles, or queues a Git call; the only side effect is a JSONL
// line appended to a file under `.orbit/tmp/`, and only while
// `ORBIT_GIT_SPAWN_TRACE=1` is set in the environment. With the flag unset every
// entry point returns on its first comparison, captures no stack, allocates
// nothing, and touches no file — which is why the flag is OFF by default and
// why `git-spawn-attribution.test.js` asserts that as a behaviour, not a
// convention.
//
// Why the caller must come from the stack: the existing executor already
// accepts a caller-supplied `label`, and on 2026-09-17 `/api/health` reported
// 26430 spawns under ~400 labels. A hand-passed label is the caller's *claim*
// about itself; it drifts silently when a call moves. Every record here
// therefore carries `caller`, taken from the frame that made the call, and the
// declared label travels beside it in `label` so the two can be compared.
//
// Why the duplicate key exists: the 2026-09-06 starvation incident measured
// 356 Git processes/min from five layers re-deriving the same two facts. Counts
// alone cannot distinguish "Orbit is busy" from "Orbit is asking the same
// question five times", so each spawn records an opaque `duplicateKey` —
// canonicalized request identity plus referenced ref plus repository — and
// whether the identical key was already seen inside `DUPLICATE_WINDOW_MS`.
// That makes "duplicates asking the same question of the same ref within 5
// seconds" a count, not an opinion.
//
// Scope and honesty: this is an observation channel, so it is fail-open by
// construction. Every filesystem and serialization step is wrapped; a trace
// failure increments a counter and does nothing else. The trace file itself is
// diagnostic scratch under `.orbit/tmp/` and DOES contain repository paths and
// argument vectors — that is the point of it — so it is never written anywhere
// else: the path guard below refuses a configured path that is not under a
// `.orbit/tmp/` directory and falls back to the safe default.
// ============================================================================

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { threadId } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { gitOperationOf } from './git-observation-cache.js';

const SCHEMA = 'orbit.git-spawn-trace/1';
const TRACE_FLAG = 'ORBIT_GIT_SPAWN_TRACE';
const TRACE_PATH_ENV = 'ORBIT_GIT_SPAWN_TRACE_PATH';

// 5 s is the brief's window: two spawns inside it that canonicalize to the same
// request identity and ref are duplicates for attribution purposes, whether or
// not the layers that issued them ever learn about each other.
export const DUPLICATE_WINDOW_MS = 5_000;
// Bounded so a long-lived server cannot grow this table without limit. 2048
// keys covers far more than 5 s of traffic (measured 2026-09-17: ~430 Git
// processes/min on a busy desktop, so ~36 in 5 s).
const DUPLICATE_TABLE_MAX = 2_048;
const CALLER_CHAIN_MAX = 6;
// A single append larger than this risks interleaving with the other thread
// writing the same file. The chain cap keeps every line far below it.
const MAX_RECORD_BYTES = 4_096;

// Global options that consume the FOLLOWING token. Without this list
// `git -C <path> status` normalizes to "path", not "status", because the value
// of -C is the first non-option token.
const GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path',
  '--super-prefix', '--config-env', '--attr-source',
]);

const PLUMBING_FILES = new Set([
  'src/git-spawn-attribution.js',
  'src/git-executor.js',
  'src/git-executor-worker.js',
  'src/instrumented-child-process.js',
  // The observation cache and the boot I/O wrapper sit between a subsystem and
  // the executor. Reporting them as the caller would make every measurement
  // subsystem indistinguishable, which is the failure this prompt exists to
  // avoid, so they are plumbing too.
  'src/git-observation-cache.js',
  'src/boot-io-context.js',
  'src/io-governor.js',
]);

const state = {
  recordsWritten: 0,
  recordsDropped: 0,
  writeFailures: 0,
  refusedPaths: 0,
  lastRefusedPath: null,
  disabledCalls: 0,
  duplicatesObserved: 0,
  lastError: null,
  writeQueue: Promise.resolve(),
};

const duplicateTable = new Map();

// ── enablement ─────────────────────────────────────────────────────────────

/**
 * Off by default. `'1'` is the only value that turns it on: `true`, `yes` and
 * an empty string are all treated as off so a stray export cannot arm a
 * production server by accident.
 */
export function gitSpawnTraceEnabled() {
  return String(process.env[TRACE_FLAG] ?? '').trim() === '1';
}

function underOrbitTmp(candidate) {
  const segments = String(candidate || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(segment => segment.toLowerCase());
  for (let index = 0; index + 1 < segments.length; index += 1) {
    if (segments[index] === '.orbit' && segments[index + 1] === 'tmp') return true;
  }
  return false;
}

/**
 * Where records go. `ORBIT_GIT_SPAWN_TRACE_PATH` may relocate the file, but
 * only to another path under a `.orbit/tmp/` directory; anything else is
 * refused and counted, and the default below is used instead. The default name
 * carries the pid so two Orbit processes never share a file, and every thread
 * of one process (the executor's worker lanes included) appends to the same
 * one, which is what makes a job record and its process record comparable.
 */
export function gitSpawnTracePath({ cwd = process.cwd() } = {}) {
  const configured = String(process.env[TRACE_PATH_ENV] ?? '').trim();
  const fallback = join(resolve(String(cwd || process.cwd())), '.orbit', 'tmp', `git-spawn-trace-${process.pid}.jsonl`);
  if (!configured) return fallback;
  const candidate = resolve(configured);
  if (underOrbitTmp(candidate)) return candidate;
  // Counted once per distinct refused path: this is a diagnostic that says
  // "the configured location was unusable", not a per-call tally, and the
  // caller may resolve the path on every spawn.
  if (state.lastRefusedPath !== candidate) {
    state.lastRefusedPath = candidate;
    state.refusedPaths += 1;
  }
  state.lastError = `refused trace path outside .orbit/tmp: ${candidate}`;
  return fallback;
}

// ── caller attribution ─────────────────────────────────────────────────────

function normalizeFramePath(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('file:///')) text = decodeURIComponent(text.slice(8));
  else if (text.startsWith('file://')) text = decodeURIComponent(text.slice(7));
  text = text.replace(/\\/g, '/');
  // Report a repo-relative frame when the frame is inside this checkout, so a
  // caller reads as `src/foo.js:12` on every machine instead of an absolute
  // path that differs per worktree.
  for (const marker of ['/src/', '/scripts/', '/tests/', '/test/', '/electron/']) {
    const at = text.lastIndexOf(marker);
    if (at >= 0) return text.slice(at + 1);
  }
  return text.replace(/^[A-Za-z]:\//, '') || null;
}

function framesOf(error) {
  const stack = String(error?.stack || '').split('\n');
  const frames = [];
  for (const line of stack) {
    const text = String(line).replace(/\\/g, '/');
    // Internal frames (`node:events:508`, `node:internal/...`) are not call
    // sites in Orbit's source, and reporting one as the caller would be worse
    // than reporting nothing: it looks like attribution and is not.
    if (/node:/.test(text)) continue;
    const match = text.match(/(.*?):(\d+):\d+\)?$/);
    if (!match) continue;
    const file = normalizeFramePath(match[1].replace(/^\s*at\s+/, '').trim());
    if (!file || !/\.(?:js|mjs|cjs|ts|tsx)$/.test(file)) continue;
    frames.push(`${file}:${match[2]}`);
  }
  return frames;
}

/**
 * The calling site, taken from the stack. Frames belonging to the tracing and
 * Git-execution plumbing are skipped, because every one of them would report
 * the same line for every caller and would therefore report nothing; the first
 * frame outside that plumbing is the caller the audit needs. Returns
 * `{ caller, chain }` — `chain` keeps the skipped frames so a surprising
 * attribution can be checked rather than argued with.
 */
export function captureGitCaller() {
  let frames = [];
  try {
    frames = framesOf(new Error());
  } catch {
    return { caller: null, chain: [] };
  }
  const chain = frames
    .filter(frame => !frame.startsWith('src/git-spawn-attribution.js'))
    .slice(0, CALLER_CHAIN_MAX);
  const caller = chain.find(frame => !PLUMBING_FILES.has(frame.slice(0, frame.lastIndexOf(':')))) || null;
  return { caller, chain };
}

// ── request identity ───────────────────────────────────────────────────────

function canonicalCwd(cwd) {
  let text = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') text = text.toLowerCase();
  return text || '.';
}

function looksLikePath(token) {
  const text = String(token || '');
  return text.includes('/') || text.includes('\\') || /^[A-Za-z]:/.test(text);
}

function canonicalArg(token) {
  const text = String(token ?? '');
  if (!looksLikePath(text)) return text;
  const normalized = text.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Split an argv into the pieces the audit groups by. `args` may or may not
 * start with the `git`/`git.exe` token: the executor passes arguments without
 * the program name, the worker spawns with it. Accepting both keeps one
 * identity function for every path, which is what makes the records comparable.
 */
export function describeGitRequest(args, { cwd = process.cwd(), input = null } = {}) {
  const raw = Array.from(args || [], value => String(value));
  const hasProgram = raw.length > 0 && /^git(\.exe)?$/i.test(raw[0]);
  const request = hasProgram ? raw.slice(1) : raw;
  const rawArgv1 = hasProgram ? (raw[1] ?? null) : (raw[0] ?? null);

  let index = 0;
  while (index < request.length) {
    const token = request[index];
    if (!token) { index += 1; continue; }
    if (GLOBAL_OPTIONS_WITH_VALUE.has(token) || GLOBAL_OPTIONS_WITH_VALUE.has(token.toLowerCase())) {
      index += 2;
      continue;
    }
    if (token.startsWith('-')) { index += 1; continue; }
    break;
  }
  const subcommand = gitOperationOf(request.slice(index)) || (request[index] || '').toLowerCase() || '';
  const ref = subcommand
    ? (request.slice(index + 1).find(token => token && !token.startsWith('-')) || null)
    : null;

  const canonicalRequest = request.map(canonicalArg);
  const canonicalDirectory = canonicalCwd(cwd);
  // A command that reads its payload from stdin has an argv that cannot
  // distinguish two DIFFERENT payloads: `git apply --cached --check --reverse -
  // --binary ...` looks identical for every patch. Measured in the #7617
  // window, that shape accounted for 675 of 760 flagged duplicates, so the
  // payload is folded into the identity whenever the caller supplies one, and
  // `identityComplete` says whether the key could tell two questions apart.
  const payload = input == null
    ? null
    : `in:${createHash('sha256')
      .update(Buffer.isBuffer(input) ? input : String(input))
      .digest('hex')
      .slice(0, 16)}`;
  const readsStdin = request.some(token => token === '-' || token === '--stdin')
    || subcommand === 'apply';
  const duplicateKey = `op:${createHash('sha256')
    .update(`${subcommand}\u0000${canonicalRequest.join('\u0001')}\u0000${canonicalDirectory}\u0000${payload || ''}`)
    .digest('hex')
    .slice(0, 16)}`;

  return {
    argv: raw,
    subcommand,
    rawArgv1,
    ref,
    duplicateKey,
    canonicalDirectory,
    identityComplete: !readsStdin || payload != null,
    payloadDigest: payload,
  };
}

// ── duplicate window ───────────────────────────────────────────────────────

function noteSpawnForKey(duplicateKey, atMs) {
  const previous = duplicateTable.get(duplicateKey);
  if (previous && atMs - previous.lastAtMs <= DUPLICATE_WINDOW_MS) {
    previous.count += 1;
    previous.lastAtMs = atMs;
    // Re-insert to keep Map iteration order as the eviction order.
    duplicateTable.delete(duplicateKey);
    duplicateTable.set(duplicateKey, previous);
    return { duplicate: true, duplicateOfTs: previous.firstAtMs, duplicateDepth: previous.count };
  }
  duplicateTable.set(duplicateKey, { firstAtMs: atMs, lastAtMs: atMs, count: 1 });
  while (duplicateTable.size > DUPLICATE_TABLE_MAX) {
    const oldest = duplicateTable.keys().next();
    if (oldest.done) break;
    duplicateTable.delete(oldest.value);
  }
  return { duplicate: false, duplicateOfTs: null, duplicateDepth: 1 };
}

// ── writing ────────────────────────────────────────────────────────────────

function emit(record, path) {
  let line;
  try {
    line = JSON.stringify(record);
  } catch (error) {
    state.recordsDropped += 1;
    state.lastError = `serialize: ${error?.message || error}`;
    return;
  }
  if (Buffer.byteLength(line) > MAX_RECORD_BYTES) {
    // Never risk an interleaved append in a shared file: drop the oversized
    // record and say so, rather than corrupt the trace.
    state.recordsDropped += 1;
    state.lastError = 'record exceeded MAX_RECORD_BYTES';
    return;
  }
  state.writeQueue = state.writeQueue
    .then(() => mkdir(dirname(path), { recursive: true }))
    .then(() => appendFile(path, `${line}\n`))
    .then(() => { state.recordsWritten += 1; })
    .catch(error => {
      state.writeFailures += 1;
      state.lastError = `append: ${error?.message || error}`;
    });
}

// ── public recording API ───────────────────────────────────────────────────

/**
 * Open a record for one Git spawn attempt. Returns `null` when tracing is off
 * (the common case) or when the descriptor is unusable, and callers must treat
 * `null` as "nothing to report" — `endGitSpawn(null)` is a no-op, so an
 * instrumented call site stays a single `const handle = ...; try { ... }
 * finally { endGitSpawn(handle, ...) }` block with no behavioural branch.
 */
export function beginGitSpawn(descriptor = {}) {
  if (!gitSpawnTraceEnabled()) {
    state.disabledCalls += 1;
    return null;
  }
  try {
    const atMs = Date.now();
    const cwd = resolve(String(descriptor.cwd || process.cwd()));
    const request = describeGitRequest(descriptor.argv || [], { cwd, input: descriptor.input ?? null });
    const suppliedCaller = descriptor.caller || null;
    const captured = suppliedCaller ? null : captureGitCaller();
    const caller = suppliedCaller || captured?.caller || null;
    const duplicateState = noteSpawnForKey(request.duplicateKey, atMs);
    if (duplicateState.duplicate) state.duplicatesObserved += 1;
    return {
      atMs,
      path: gitSpawnTracePath({ cwd }),
      base: {
        schema: SCHEMA,
        ts: atMs,
        iso: new Date(atMs).toISOString(),
        pid: process.pid,
        thread: threadId,
        phase: String(descriptor.phase || 'spawn'),
        id: descriptor.id ?? null,
        label: descriptor.label == null ? null : String(descriptor.label),
        caller,
        callerKind: suppliedCaller ? 'given' : 'stack',
        callerChain: captured?.chain || (suppliedCaller ? [suppliedCaller] : []),
        argv: request.argv,
        subcommand: request.subcommand,
        rawArgv1: request.rawArgv1,
        ref: request.ref,
        cwd: request.canonicalDirectory,
        serviceClass: descriptor.serviceClass ? String(descriptor.serviceClass) : null,
        timeoutMs: Number.isFinite(Number(descriptor.timeoutMs)) ? Number(descriptor.timeoutMs) : null,
        duplicateKey: request.duplicateKey,
        identityComplete: request.identityComplete,
        payloadDigest: request.payloadDigest,
        duplicate: duplicateState.duplicate,
        duplicateOfTs: duplicateState.duplicateOfTs,
        duplicateDepth: duplicateState.duplicateDepth,
        duplicateWindowMs: DUPLICATE_WINDOW_MS,
      },
    };
  } catch (error) {
    state.recordsDropped += 1;
    state.lastError = `begin: ${error?.message || error}`;
    return null;
  }
}

export function endGitSpawn(handle, outcome = {}) {
  if (!handle) return null;
  try {
    const endedAtMs = Date.now();
    const record = {
      ...handle.base,
      durationMs: Math.max(0, endedAtMs - handle.atMs),
      endedAtMs,
      status: Number.isFinite(Number(outcome.status)) ? Number(outcome.status) : null,
      error: outcome.error ? String(outcome.error).slice(0, 200) : null,
    };
    emit(record, handle.path);
    return record;
  } catch (error) {
    state.recordsDropped += 1;
    state.lastError = `end: ${error?.message || error}`;
    return null;
  }
}

/**
 * Convenience wrapper for a synchronous call site: records the spawn around
 * `run()`, rethrows whatever `run()` throws, and adds no control flow of its
 * own. With tracing off this is `return run()`.
 */
export function traceGitSpawnSync(descriptor, run) {
  const handle = beginGitSpawn(descriptor);
  if (!handle) return run();
  try {
    const result = run();
    endGitSpawn(handle, { status: result?.status ?? 0 });
    return result;
  } catch (error) {
    endGitSpawn(handle, { status: Number.isFinite(Number(error?.status)) ? Number(error.status) : -1, error: error?.message });
    throw error;
  }
}

/**
 * Async equivalent. The record is closed when the promise settles, so
 * `durationMs` is the awaited wall-clock of the underlying call, not of the
 * wrapper.
 */
export function traceGitSpawnAsync(descriptor, run) {
  const handle = beginGitSpawn(descriptor);
  if (!handle) return run();
  return Promise.resolve()
    .then(run)
    .then(
      result => {
        endGitSpawn(handle, { status: result?.status ?? 0 });
        return result;
      },
      error => {
        endGitSpawn(handle, { status: Number.isFinite(Number(error?.status)) ? Number(error.status) : -1, error: error?.message });
        throw error;
      },
    );
}

export function gitSpawnTraceStats() {
  return {
    enabled: gitSpawnTraceEnabled(),
    path: gitSpawnTraceEnabled() ? gitSpawnTracePath() : null,
    recordsWritten: state.recordsWritten,
    recordsDropped: state.recordsDropped,
    writeFailures: state.writeFailures,
    refusedPaths: state.refusedPaths,
    disabledCalls: state.disabledCalls,
    duplicatesObserved: state.duplicatesObserved,
    trackerSize: duplicateTable.size,
    lastError: state.lastError,
  };
}

/** Serializes outstanding appends so a test can read a complete file. */
export async function flushGitSpawnTrace() {
  await state.writeQueue.catch(() => {});
}

export async function resetGitSpawnTraceForTests() {
  await flushGitSpawnTrace();
  duplicateTable.clear();
  state.recordsWritten = 0;
  state.recordsDropped = 0;
  state.writeFailures = 0;
  state.refusedPaths = 0;
  state.lastRefusedPath = null;
  state.disabledCalls = 0;
  state.duplicatesObserved = 0;
  state.lastError = null;
  state.writeQueue = Promise.resolve();
}

/**
 * The Git program name a child-process call is spawning, or null when it is
 * not Git. Shared by the facade so an argv array, an exe-suffixed name and a
 * full path ending in the program name all classify identically.
 */
export function gitProgramOf(command) {
  const text = String(command ?? '').trim();
  if (!text) return null;
  const base = text.replace(/\\/g, '/').split('/').pop();
  return /^git(\.exe)?$/i.test(base) ? base : null;
}
