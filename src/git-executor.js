import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveGitExecution } from './git-capability.js';
import { cpus } from 'node:os';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { log } from './logger.js';
import { redactGitCredentials } from './redact.js';
import { runBootIoOperation } from './boot-io-context.js';
import { createIoGovernor } from './io-governor.js';
import { evictMapToSize, memoryPressureMaxEntries, touchMapEntry } from './memory-pressure-bounds.js';
import {
  BACKGROUND_STARVATION_CEILING_MS,
  GIT_SERVICE_CLASSES,
  normalizeGitServiceClass,
  planGitAdmission,
  summarizeServiceClasses,
} from './git-service-class.js';
import {
  GIT_EVIDENCE_CLASSES,
  environmentPartitionIdentity,
  gitObservationCache,
  gitOperationOf,
} from './git-observation-cache.js';
// #7617 — attribution, not behaviour. Off unless ORBIT_GIT_SPAWN_TRACE=1, in
// which case every job and every process the worker actually starts is recorded
// with the caller's file:line and a duplicate key. It wraps the existing job
// creation and worker progress handling; it adds no cache, no throttle and no
// scheduling of its own.
import { beginGitSpawn, captureGitCaller, endGitSpawn, gitSpawnTraceEnabled } from './git-spawn-attribution.js';

const WORKER_URL = new URL('./git-executor-worker.js', import.meta.url);
// Git is primarily disk-bound here. Two independent worker lanes preserve
// cross-project progress without allowing a six-launch burst to create four
// simultaneous Git subprocess trees on top of dependency and PTY workers.
// This is a Git-domain bound, not a node-global launch gate: admitted launches
// keep their leases and queue fairly for the next worker.
const POOL_SIZE = Math.max(1, Math.min(2, cpus().length || 1));
// Dispatch preference order for queued jobs. Set by the caller via
// `options.lane`; an unrecognised value degrades to 'default'.
const PRIORITY_LANES = ['interactive', 'recovery'];
const KNOWN_LANES = new Set([...PRIORITY_LANES, 'default']);
// Worker tasks that operate on OS processes, not on a repository. They neither
// serialize with the cwd's repository nor invalidate its Git observations.
const PROCESS_TASKS = new Set(['reap-process-tree']);

const gitLaneContext = new AsyncLocalStorage();

function normalizeLane(lane) {
  const named = String(lane ?? gitLaneContext.getStore() ?? '').trim().toLowerCase();
  return KNOWN_LANES.has(named) ? named : 'default';
}

/**
 * Run `fn` with a declared dispatch lane for every Git call it awaits. This
 * exists so a route can say "a person is waiting on this" once, instead of
 * threading an option through every intermediate module. The lane is always
 * declared by the caller; nothing here infers priority from the command.
 *
 * Keep the scope tight: AsyncLocalStorage is inherited by timers and promise
 * chains created inside it, so wrapping long-lived background work would
 * mislabel that work as interactive.
 */
export function runWithGitLane(lane, fn) {
  return gitLaneContext.run(normalizeLane(lane), fn);
}

/** The lane a Git call made from here would take when it names none. */
export function currentGitLane() {
  return normalizeLane(undefined);
}
const FACT_TTL_MS = 2_000;
const FACT_CACHE_MAX = 128;
const MUTATING_OPS = new Set([
  'add', 'am', 'apply', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit',
  'fetch', 'merge', 'mv', 'pull', 'push', 'rebase', 'reset', 'restore', 'rm',
  'stash', 'switch', 'tag', 'worktree',
]);
// Exact, overlapping repository reads are observations of the same moment.  They
// must share one worker job instead of multiplying behind the disk workers.
// Keep this an allow-list: global-option/alias commands (for example `git -c ...`)
// may hide a mutating operation and therefore must never be coalesced implicitly.
const COALESCIBLE_READ_OPS = new Set([
  'branch', 'cat-file', 'diff', 'diff-tree', 'for-each-ref', 'log', 'ls-files',
  'merge-base', 'name-rev', 'rev-list', 'rev-parse', 'show', 'show-ref',
  'status', 'symbolic-ref',
]);

let nextId = 1;
let nextWorkerIndex = 0;
let spawnCount = 0;
const spawnCountByLabel = new Map();
const gitProcessStarts = [];
const gitProcessStartsByLabel = new Map();
const workers = Array.from({ length: POOL_SIZE }, () => null);
const pending = new Map();
const queued = [];
const factCache = new Map();
const inFlightFacts = new Map();
const inFlightReads = new Map();
const drainingRepositories = new Set();
let readEpoch = 0;
let coalescedReadCount = 0;
let shuttingDown = false;
let gitExecutorLogger = log;
// #7188 — queue-wait accounting. A bounded ring is enough for a p95 and keeps
// the executor from growing without bound on a long-lived server.
const QUEUE_WAIT_SAMPLE_LIMIT = 512;
const queueWaitSamplesMs = [];
const queueWaitSamplesByServiceClass = new Map();
let peakQueueBacklog = 0;
let backgroundYieldCount = 0;
let backgroundStarvationAdmissions = 0;
let deferredDispatchTimer = null;

function recordQueueWait(job) {
  const waitMs = Math.max(0, (Number(job.dispatchedAtMs) || Date.now()) - (Number(job.queuedAtMs) || Date.now()));
  queueWaitSamplesMs.push(waitMs);
  if (queueWaitSamplesMs.length > QUEUE_WAIT_SAMPLE_LIMIT) queueWaitSamplesMs.shift();
  const serviceClass = job.serviceClass || GIT_SERVICE_CLASSES.COMPLETION;
  let samples = queueWaitSamplesByServiceClass.get(serviceClass);
  if (!samples) {
    samples = [];
    queueWaitSamplesByServiceClass.set(serviceClass, samples);
  }
  samples.push(waitMs);
  if (samples.length > QUEUE_WAIT_SAMPLE_LIMIT) samples.shift();
}

function percentile(samples, fraction) {
  if (!samples || samples.length === 0) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

// Background work that yields admission needs a wakeup of its own: if the pool
// then goes completely idle, nothing else would call dispatchQueued and the
// deferred job would wait for the next unrelated Git call.
function scheduleDeferredDispatch(delayMs) {
  if (deferredDispatchTimer) return;
  deferredDispatchTimer = setTimeout(() => {
    deferredDispatchTimer = null;
    dispatchQueued();
  }, Math.max(25, Math.min(1_000, Number(delayMs) || 250)));
  deferredDispatchTimer.unref?.();
}

function recordSpawnLabel(context) {
  const label = String(context?.label || 'unknown');
  spawnCountByLabel.set(label, (spawnCountByLabel.get(label) || 0) + 1);
}

function recordGitProcessStart(context) {
  const startedAtMs = Date.now();
  const label = String(context?.label || 'unknown');
  gitProcessStarts.push({ startedAtMs, label });
  gitProcessStartsByLabel.set(label, (gitProcessStartsByLabel.get(label) || 0) + 1);
  const cutoff = startedAtMs - 60_000;
  while (gitProcessStarts.length && gitProcessStarts[0].startedAtMs < cutoff) {
    gitProcessStarts.shift();
  }
}

function gitProcessStartsLastMinuteByLabel() {
  const cutoff = Date.now() - 60_000;
  const counts = {};
  for (const entry of gitProcessStarts) {
    if (entry.startedAtMs >= cutoff) counts[entry.label] = (counts[entry.label] || 0) + 1;
  }
  return counts;
}
let gitJobGovernor = null;
const mutationListeners = new Set();

// Git operations that can move the active branch, HEAD, or the stash stack.
// Caches keyed on "what does this repository's stash look like right now" are
// only correct until one of these runs, so the executor is the one place that
// can tell every such cache the moment it stops being correct.
export const BRANCH_OR_STASH_MUTATING_OPS = new Set([
  'am', 'apply', 'checkout', 'cherry-pick', 'commit', 'merge', 'pull',
  'rebase', 'reset', 'restore', 'revert', 'stash', 'switch',
]);

// `git apply --check` parses and validates a patch without touching the index or
// worktree. Treating it as a mutation makes content-audit probes invalidate Git
// facts and recursively schedule another target-advance audit.
function gitArgsMutateRepository(args = []) {
  const operation = String(args[0] || '').toLowerCase();
  if (operation === 'apply' && args.includes('--check')) return false;
  return MUTATING_OPS.has(operation);
}

/**
 * Subscribe to repository-mutating Git operations. Listeners receive the
 * resolved working directory and the argv that mutated it, and must not throw.
 * Returns an unsubscribe function.
 */
export function onGitMutation(listener) {
  if (typeof listener !== 'function') return () => {};
  mutationListeners.add(listener);
  return () => mutationListeners.delete(listener);
}

function emitGitMutation(cwd, args) {
  if (mutationListeners.size === 0) return;
  for (const listener of mutationListeners) {
    try {
      listener(cwd, args);
    } catch (error) {
      emitGitExecutorLog(`[git-executor] MUTATION-LISTENER error=${error?.message || String(error)}`);
    }
  }
}

export function scrubGitExecutorLogText(value) {
  return redactGitCredentials(typeof value === 'string' ? value : String(value));
}

function emitGitExecutorLog(value) {
  gitExecutorLogger(scrubGitExecutorLogText(value));
}

function jobContext(cwd, args, options = {}) {
  return {
    args: Array.from(args || [], arg => String(arg)),
    cwd: resolve(String(cwd || '.')),
    label: String(options.label || 'unknown'),
    // #8468 — set only for a non-git launch sharing this worker path.
    command: workerCommand(options),
  };
}

function workerCommand(options = {}) {
  return typeof options.command === 'string' && options.command ? options.command : null;
}

function attributedGitOptions(options) {
  if (options.label && options.label !== 'unknown') return options;
  // Capture at the public entry point, before asynchronous scheduling erases
  // the caller. Emit only a relative source location, never arguments or paths
  // to the user's repositories. Explicit labels remain authoritative.
  const stack = String(new Error().stack || '').split('\n');
  for (const frame of stack) {
    const match = frame.replace(/\\/g, '/').match(/\/(src\/[^()\n]+?):(\d+):\d+\)?$/);
    if (!match || match[1] === 'src/git-executor.js') continue;
    return { ...options, label: `source:${match[1]}:${match[2]}` };
  }
  return { ...options, label: 'unknown' };
}

function gitMetadataDirectories(cwd) {
  let repositoryRoot = resolve(String(cwd || '.'));
  try {
    while (!existsSync(join(repositoryRoot, '.git'))) {
      const parent = dirname(repositoryRoot);
      if (parent === repositoryRoot) return [];
      repositoryRoot = parent;
    }
    const dotGit = join(repositoryRoot, '.git');
    if (!existsSync(dotGit)) return [];
    let administrative = dotGit;
    if (!statSync(dotGit).isDirectory()) {
      const pointer = readFileSync(dotGit, 'utf8');
      const match = pointer.match(/^\s*gitdir:\s*(.+?)\s*$/mi);
      if (match) administrative = resolve(dirname(dotGit), match[1]);
    }
    const commonPointer = join(administrative, 'commondir');
    const common = existsSync(commonPointer)
      ? resolve(administrative, readFileSync(commonPointer, 'utf8').trim())
      : administrative;
    return [...new Set([administrative, common])];
  } catch (error) {
    // Bare repositories and not-yet-initialized fixture directories retain cwd
    // identity. Git itself remains authoritative for any eventual error.
    emitGitExecutorLog(`[git-executor] METADATA-FALLBACK cwd=${repositoryRoot} error=${error?.message || String(error)}`);
    return Array.from({ length: 0 });
  }
}

function repositoryKey(cwd) {
  const metadata = gitMetadataDirectories(cwd);
  return resolve(metadata.at(-1) || String(cwd || '.')).toLowerCase();
}

// Callers that already know their serialization scope can keep the admission
// path entirely free of synchronous filesystem probes.  This is important for
// pre-pull work: under a contended Git directory, probing .git synchronously
// before a worker is even selected can itself hold the Electron main loop.
// The default still resolves the common Git directory so generic callers and
// linked-worktree serialization retain their existing protection.
function requestedRepositoryKey(cwd, options = {}) {
  const supplied = String(options.repositoryKey || '').trim();
  return supplied ? resolve(supplied).toLowerCase() : repositoryKey(cwd);
}

function inspectGitLocks(cwd) {
  const lockPaths = [];
  const visited = new Set();
  const queue = gitMetadataDirectories(cwd).map(path => ({ path, depth: 0 }));
  while (queue.length > 0 && visited.size < 256 && lockPaths.length < 32) {
    const entry = queue.shift();
    const key = resolve(entry.path).toLowerCase();
    if (visited.has(key)) continue;
    visited.add(key);
    let children;
    try { children = readdirSync(entry.path, { withFileTypes: true }); } catch { continue; }
    for (const child of children) {
      const childPath = join(entry.path, child.name);
      if (child.isFile() && child.name.endsWith('.lock')) {
        lockPaths.push(childPath);
      } else if (child.isDirectory() && entry.depth < 4 && !['objects', 'logs', 'hooks'].includes(child.name)) {
        queue.push({ path: childPath, depth: entry.depth + 1 });
      }
    }
  }
  const roots = gitMetadataDirectories(cwd);
  return [...new Set(lockPaths.map(path => {
    const root = roots.find(candidate => path.toLowerCase().startsWith(candidate.toLowerCase())) || dirname(path);
    return relative(root, path) || path;
  }))];
}

function gitLockFailureDetails(cwd, result, observedAtMs = Date.now()) {
  if (result?.status === 0) return [];
  const output = `${typeof result?.stderr === 'string' ? result.stderr : ''}\n${result?.error?.message || ''}`;
  if (!/(?:unable|cannot|could not) to create .*\.lock|another git process|index\.lock|cannot lock ref/i.test(output)) return [];
  const details = [];
  for (const root of gitMetadataDirectories(cwd)) {
    const candidates = [join(root, 'index.lock')];
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      try {
        const info = statSync(path);
        const recordedMtimeMs = Number(info.mtimeMs);
        const ageMs = Math.max(0, observedAtMs - (Number.isFinite(recordedMtimeMs) ? recordedMtimeMs : observedAtMs));
        details.push({ path: resolve(path), ageMs, size: Number(info.size) || 0 });
      } catch { /* Git's own error remains authoritative when the file races away. */ }
    }
  }
  return details;
}

function formatLockFailureAge(ageMs) {
  const bounded = Math.max(0, Number(ageMs) || 0);
  if (bounded < 60_000) return `${Math.floor(bounded / 1000)}s`;
  if (bounded < 3_600_000) return `${Math.floor(bounded / 60_000)}m`;
  return `${Math.floor(bounded / 3_600_000)}h`;
}

function decorateGitLockFailureResult(cwd, result) {
  const locks = gitLockFailureDetails(cwd, result);
  if (!locks.length) return result;
  const explanation = `Git operation blocked by ${locks.map(lock => `${lock.path} (age ${formatLockFailureAge(lock.ageMs)}, ${lock.size} bytes)`).join(', ')}.`;
  const stderr = [typeof result.stderr === 'string' ? result.stderr.trimEnd() : '', explanation].filter(Boolean).join('\n');
  return {
    ...result,
    stderr,
    error: result.error ? { ...result.error, message: `${result.error.message || 'Git operation failed.'} ${explanation}` } : result.error,
    gitLockFailure: { locks, message: explanation },
  };
}

function contextText(job) {
  return `${job.command || 'git'} ${job.args.join(' ')} in ${job.cwd} (caller=${job.label})`;
}

// Git predicates are deliberately an explicit allow-list. A non-zero process
// status is only reclassified as an answer where Git documents that status as
// one; every other command keeps its ordinary error semantics at the caller.
function gitPredicateResult(args, result) {
  if (args?.[0] !== 'merge-base' || args?.[1] !== '--is-ancestor') return null;
  if (result?.status === 0) return true;
  if (result?.status === 1) return false;
  return null;
}

function timeoutMessage(job, timeout) {
  return `${contextText(job)} timed out after ${timeout}ms`;
}

function timeoutDiagnostics(job, observedAtMs = Date.now()) {
  const queuedAtMs = Number(job.queuedAtMs) || observedAtMs;
  const dispatchedAtMs = Number(job.dispatchedAtMs) || null;
  const workerStartedAtMs = Number(job.workerStartedAtMs) || null;
  const firstGitStartedAtMs = Number(job.firstGitStartedAtMs) || null;
  const currentGit = job.currentGit || null;
  const completedGitProcessRunMs = Math.max(0, Number(job.completedGitProcessRunMs) || 0);
  const currentGitProcessRunMs = currentGit?.startedAtMs
    ? Math.max(0, observedAtMs - currentGit.startedAtMs)
    : 0;
  const gitProcessRunMs = completedGitProcessRunMs + currentGitProcessRunMs;
  const taskRunMs = workerStartedAtMs ? Math.max(0, observedAtMs - workerStartedAtMs) : null;
  // A bounded pre-pull probe can time out precisely while Git metadata is
  // contended. Do not turn its timeout callback into an unbounded synchronous
  // directory walk on the Electron loop; the worker timeout remains fully
  // attributed, with lock inspection marked unavailable for that one path.
  const lockInspectionSkipped = job.skipMainThreadLockDiagnostics === true;
  const locks = lockInspectionSkipped ? [] : inspectGitLocks(currentGit?.cwd || job.cwd);
  const queuedNow = queued.filter(candidate => candidate && pending.has(candidate.id));
  return {
    budgetScope: 'run-after-dispatch',
    budgetMs: Number(job.timeout) || null,
    taskName: job.task?.name || null,
    lane: job.lane || 'default',
    waitingOn: !dispatchedAtMs
      ? 'worker-queue'
      : !workerStartedAtMs
        ? 'worker-start'
        : currentGit
          ? 'git-process'
          : `task-phase:${job.currentPhase || 'unknown'}`,
    queueDepthAheadAtEnqueue: Number(job.queueDepthAheadAtEnqueue) || 0,
    pendingDepthAheadAtEnqueue: Number(job.pendingDepthAheadAtEnqueue) || 0,
    repositoryQueueDepthAheadAtEnqueue: Number(job.repositoryQueueDepthAheadAtEnqueue) || 0,
    queueDepthAtTimeout: queuedNow.length,
    repositoryQueueDepthAtTimeout: queuedNow.filter(candidate => candidate.repositoryKey === job.repositoryKey).length,
    queueWaitMs: dispatchedAtMs ? Math.max(0, dispatchedAtMs - queuedAtMs) : Math.max(0, observedAtMs - queuedAtMs),
    workerWaitMs: workerStartedAtMs
      ? Math.max(0, workerStartedAtMs - queuedAtMs)
      : Math.max(0, observedAtMs - queuedAtMs),
    elapsedSinceEnqueueMs: Math.max(0, observedAtMs - queuedAtMs),
    runBudgetElapsedMs: dispatchedAtMs ? Math.max(0, observedAtMs - dispatchedAtMs) : 0,
    dispatchToWorkerStartMs: dispatchedAtMs && workerStartedAtMs
      ? Math.max(0, workerStartedAtMs - dispatchedAtMs)
      : null,
    waitBeforeFirstGitProcessMs: dispatchedAtMs && firstGitStartedAtMs
      ? Math.max(0, firstGitStartedAtMs - dispatchedAtMs)
      : dispatchedAtMs ? Math.max(0, observedAtMs - dispatchedAtMs) : null,
    gitProcessRunMs,
    gitProcessesCompleted: Math.max(0, Number(job.gitProcessesCompleted) || 0),
    taskRunMs,
    taskNonGitRunMs: taskRunMs == null ? null : Math.max(0, taskRunMs - gitProcessRunMs),
    currentPhase: job.currentPhase || null,
    currentGitArgs: currentGit?.args || job.lastGit?.args || (job.task ? null : job.args),
    currentGitCwd: currentGit?.cwd || job.lastGit?.cwd || (job.task ? null : job.cwd),
    blockedOnGitLock: lockInspectionSkipped ? null : Boolean(currentGit && locks.length > 0),
    gitLockObservation: lockInspectionSkipped
      ? 'skipped-to-preserve-main-thread-responsiveness'
      : locks.length > 0 ? 'lock-file-observed-while-git-active' : 'no-lock-file-observed',
    gitLockPaths: locks,
  };
}

function decorateTimeoutError(error, job, timeout) {
  const decorated = error instanceof Error
    ? error
    : new Error(error?.message || timeoutMessage(job, timeout));
  const diagnostics = error?.diagnostics || timeoutDiagnostics(job);
  decorated.message = `${timeoutMessage(job, timeout)}; diagnostics=${JSON.stringify(diagnostics)}`;
  decorated.code = 'ETIMEDOUT';
  decorated.args = [...job.args];
  decorated.cwd = job.cwd;
  decorated.label = job.label;
  decorated.timeout = timeout;
  decorated.diagnostics = diagnostics;
  return decorated;
}

function logTimeout(job, timeout, error) {
  if (job.timeoutLogged) return;
  job.timeoutLogged = true;
  const level = shuttingDown ? ' level=info' : '';
  const diagnostics = error?.diagnostics || timeoutDiagnostics(job);
  emitGitExecutorLog(`[git-executor] TIMEOUT ${job.command || 'git'} ${job.args.join(' ')} cwd=${job.cwd} caller=${job.label}${level} diagnostics=${JSON.stringify(diagnostics)}`);
  if (error && typeof error === 'object') error.timeoutLogged = true;
}

function observeRejection(promise, job) {
  // This branch is deliberately not returned: callers still receive the
  // original rejection, while Node sees a handled crash-prevention branch.
  promise.catch((error) => {
    if (error?.code === 'ETIMEDOUT') {
      if (error.timeoutLogged) return;
      logTimeout(job, job.timeout, error);
      return;
    }
    emitGitExecutorLog(`[git-executor] REJECTION ${contextText(job)} code=${error?.code || 'unknown'} error=${error?.message || String(error)}`);
  });
  return promise;
}

export function setGitExecutorShuttingDown(value = true) {
  shuttingDown = value === true;
}

export function setGitExecutorLoggerForTests(logger) {
  gitExecutorLogger = typeof logger === 'function' ? logger : log;
}

// The server owns the one process-wide policy scheduler.  The executor only
// retains it as the admission endpoint for the façade; it never creates or
// supplements scheduling policy of its own.
export function setGitJobGovernor(governor) {
  gitJobGovernor = governor && typeof governor.run === 'function' ? governor : null;
}

function configuredGitJobGovernor() {
  // Standalone maintenance helpers are also exercised outside server startup.
  // They still receive governor admission; the server replaces this neutral
  // instance with its health-aware, process-wide governor before runtime work.
  if (!gitJobGovernor) gitJobGovernor = createIoGovernor();
  return gitJobGovernor;
}

function unrefWorkerWhenIdle(index) {
  if ([...pending.values()].some(job => job.workerIndex === index)) return;
  workers[index]?.unref?.();
}

function projectKey(cwd) {
  return resolve(String(cwd || '.')).toLowerCase();
}

/**
 * #7188 — the canonical repository identity every observation is keyed on.
 * Linked worktrees of one repository share it, which is what lets two run
 * worktrees asking the same question about the same remote share one read.
 * Exported so callers key their observations exactly as the executor
 * serializes and invalidates them.
 */
export function canonicalRepositoryIdentity(cwd) {
  return repositoryKey(cwd);
}

/**
 * Announce an Orbit-known repository change to the observation cache. Called
 * for every mutation the executor performs, and available to callers that
 * mutate a repository through another seam (an integration worker task, a push
 * confirmed elsewhere) so a derived observation cannot outlive its state.
 */
export function invalidateGitObservations(cwd, reason = 'git-executor-mutation') {
  let dropped = 0;
  const seen = new Set();
  for (const identity of [projectKey(cwd), repositoryKey(cwd)]) {
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    dropped += gitObservationCache.invalidateRepository(identity, reason);
  }
  return dropped;
}

function readCoalesceKey(cwd, args, options = {}) {
  const operation = String(args?.[0] || '').toLowerCase();
  if (!COALESCIBLE_READ_OPS.has(operation) || MUTATING_OPS.has(operation)) return null;
  if (options.coalesce === false || options.input !== undefined) return null;
  // A custom environment can materially change filters, object databases, and
  // config.  Callers may opt in explicitly when they know it is equivalent.
  if (options.env && options.env !== process.env && options.coalesce !== true) return null;
  return JSON.stringify([
    projectKey(cwd),
    readEpoch,
    Array.from(args || [], value => String(value)),
    options.encoding || 'utf8',
    options.discardStdout === true,
    options.discardStderr === true,
    Math.max(100, Number(options.timeout) || 30_000),
    Number(options.maxBuffer) || null,
  ]);
}

function groupedCounts(jobs, selector) {
  const counts = new Map();
  for (const job of jobs) {
    const key = selector(job);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Object.fromEntries([...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 12));
}

function workerLoad(index) {
  let count = 0;
  for (const job of pending.values()) {
    if (job.workerIndex === index) count += 1;
  }
  return count;
}

function workerIndex() {
  for (let offset = 0; offset < POOL_SIZE; offset += 1) {
    const index = (nextWorkerIndex + offset) % POOL_SIZE;
    if (workerLoad(index) === 0) {
      nextWorkerIndex = (index + 1) % POOL_SIZE;
      return index;
    }
  }
  return -1;
}

function queuedJobIndex() {
  const runningJobs = [...pending.values()].filter(job => Number.isInteger(job.workerIndex));
  const activeRepositories = new Set(runningJobs.map(job => job.repositoryKey));
  for (const repository of drainingRepositories) activeRepositories.add(repository);
  const dispatchable = queued
    .map((job, index) => ({ job, index }))
    .filter(({ job }) => job && pending.has(job.id) && !activeRepositories.has(job.repositoryKey));
  if (dispatchable.length === 0) return -1;
  // Lanes are declared by the caller, never inferred. `interactive` is for work
  // a person is actively waiting on (a button press, a route they are staring
  // at); `recovery` unblocks a stuck repository; everything else is `default`.
  //
  // #7188 adds the orthogonal question the lane never answered: what KIND of
  // work is this. Background sampling yields admission whenever foreground or
  // completion work is waiting and never occupies the whole pool, while a
  // starvation ceiling still guarantees it eventually runs. Dispatch order is
  // the only thing decided here — nothing running is ever preempted, so a
  // repository mutation in flight is untouched.
  const plan = planGitAdmission({
    candidates: dispatchable.map(({ job, index }) => ({
      index,
      serviceClass: job.serviceClass,
      lane: job.lane,
      queuedAtMs: job.queuedAtMs,
      mutating: job.mutating === true,
    })),
    running: runningJobs.map(job => ({ serviceClass: job.serviceClass, lane: job.lane })),
    poolSize: POOL_SIZE,
    nowMs: Date.now(),
    priorityLanes: PRIORITY_LANES,
  });
  if (plan.index < 0) {
    if (String(plan.reason || '').startsWith('background-')) {
      backgroundYieldCount += 1;
      scheduleDeferredDispatch(250);
    }
    return -1;
  }
  if (plan.reason === 'starvation-ceiling' && plan.serviceClass === GIT_SERVICE_CLASSES.BACKGROUND) {
    backgroundStarvationAdmissions += 1;
  }
  return plan.index;
}

function rejectWorkerJobs(index, error) {
  for (const [id, job] of pending) {
    if (job.workerIndex !== index) continue;
    clearTimeout(job.timer);
    pending.delete(id);
    job.reject(error);
  }
  dispatchQueued();
}

function restoreWorkerBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  throw new TypeError('git executor worker returned a non-binary stream for buffer encoding');
}

function ensureWorker(index) {
  if (workers[index]) return workers[index];
  const worker = new Worker(WORKER_URL, { execArgv: [] });
  worker.on('message', (message) => {
    const job = pending.get(message?.id);
    if (!job) return;
    if (message?.type === 'progress') {
      const progress = message.progress || {};
      if (progress.event === 'worker-start') job.workerStartedAtMs = Number(progress.atMs) || Date.now();
      if (progress.event === 'task-phase') job.currentPhase = String(progress.phase || 'unknown');
      if (progress.event === 'git-start') {
        if (!job.command) recordGitProcessStart(job);
        const startedAtMs = Number(progress.atMs) || Date.now();
        if (!job.firstGitStartedAtMs) job.firstGitStartedAtMs = startedAtMs;
        job.currentPhase = String(progress.phase || job.currentPhase || 'git');
        job.currentGit = {
          sequence: progress.sequence,
          startedAtMs,
          args: Array.isArray(progress.args) ? progress.args.map(String) : [],
          cwd: resolve(String(progress.cwd || job.cwd)),
        };
        // #7617 — the worker's own record (phase 'process') carries the real
        // argv, cwd and duration; this one exists so the caller does not, and
        // it keeps the job's stack-derived caller next to the process when the
        // two are read together.
        const trace = job.gitSpawnTrace;
        if (trace) {
          job.currentGit.traceHandle = beginGitSpawn({
            argv: ['git', ...job.currentGit.args],
            cwd: job.currentGit.cwd,
            phase: 'process',
            id: job.id,
            label: job.label,
            caller: trace.caller,
            serviceClass: job.serviceClass,
          });
        }
      }
      if (progress.event === 'git-end') {
        job.lastGitDurationMs = Number(progress.durationMs) || 0;
        if (job.currentGit?.sequence === progress.sequence) {
          job.completedGitProcessRunMs = (Number(job.completedGitProcessRunMs) || 0) + job.lastGitDurationMs;
          job.gitProcessesCompleted = (Number(job.gitProcessesCompleted) || 0) + 1;
          job.lastGit = { ...job.currentGit, durationMs: job.lastGitDurationMs, status: progress.status };
          if (job.currentGit.traceHandle) endGitSpawn(job.currentGit.traceHandle, { status: progress.status });
          job.currentGit = null;
        }
      }
      return;
    }
    clearTimeout(job.timer);
    try {
      const result = message.result;
      if (result?.error?.code === 'ETIMEDOUT' && !result.error.diagnostics) {
        result.error.diagnostics = timeoutDiagnostics(job);
      }
      pending.delete(message.id);
      if (job.workerOptions.encoding === 'buffer' && result) {
        result.stdout = restoreWorkerBuffer(result.stdout);
        result.stderr = restoreWorkerBuffer(result.stderr);
      }
      job.resolve(result);
    } catch (error) {
      pending.delete(message.id);
      job.reject(error);
    }
    unrefWorkerWhenIdle(index);
    dispatchQueued();
  });
  worker.on('error', (error) => {
    if (workers[index] !== worker) return;
    workers[index] = null;
    rejectWorkerJobs(index, error);
  });
  worker.on('exit', (code) => {
    if (workers[index] !== worker) return;
    workers[index] = null;
    if (code !== 0) rejectWorkerJobs(index, new Error(`git executor worker exited with code ${code}`));
  });
  workers[index] = worker;
  // Adding the message listener refs the worker's MessagePort. Unref only
  // after listeners are installed so short-lived CLI/test processes can exit.
  worker.unref?.();
  return worker;
}

function dispatchQueued() {
  while (queued.length > 0) {
    const index = workerIndex();
    if (index < 0) return;
    const queueIndex = queuedJobIndex();
    if (queueIndex < 0) return;
    const [job] = queued.splice(queueIndex, 1);
    if (!job || !pending.has(job.id)) continue;
    job.workerIndex = index;
    job.dispatchedAtMs = Date.now();
    recordQueueWait(job);
    job.timer = job.timeout === 0 ? null : setTimeout(() => {
      if (!pending.has(job.id)) return;
      pending.delete(job.id);
      const error = decorateTimeoutError(new Error(timeoutMessage(job, job.timeout)), job, job.timeout);
      logTimeout(job, job.timeout, error);
      job.reject(error);
      // A repository task can contain several synchronous Git probes inside
      // the worker. Terminate that worker at the task budget so a wedged task
      // cannot silently occupy a pool slot forever after its caller timed out.
      let dispatchAfterTermination = false;
      if (job.task && workers[index]) {
        const timedOutWorker = workers[index];
        workers[index] = null;
        drainingRepositories.add(job.repositoryKey);
        dispatchAfterTermination = true;
        void timedOutWorker.terminate().finally(() => {
          drainingRepositories.delete(job.repositoryKey);
          dispatchQueued();
        });
      }
      unrefWorkerWhenIdle(index);
      if (!dispatchAfterTermination) dispatchQueued();
    // The worker owns a bounded tree-kill/reap phase on timeout. Keep this
    // watchdog behind that phase so its repository slot is not reused early.
    }, job.task ? job.timeout : job.timeout + 7_000);
    job.timer?.unref?.();
    try {
      const worker = ensureWorker(index);
      worker.ref?.();
      worker.postMessage({
        id: job.id,
        cwd: job.cwd,
        args: job.args,
        options: job.workerOptions,
        task: job.task || null,
        gitExecution: resolveGitExecution(job.workerOptions?.env),
      });
    } catch (error) {
      clearTimeout(job.timer);
      pending.delete(job.id);
      job.reject(error);
      unrefWorkerWhenIdle(index);
    }
  }
}

/**
 * Run a Git-heavy repository task inside the existing Git worker pool. This is
 * intentionally narrow: callers cannot submit source code, only a reviewed
 * task name and structured-cloneable payload implemented by the worker.
 */
export function runGitTaskInWorker(cwd, task, payload, options = {}) {
  options = attributedGitOptions(options);
  const normalizedCwd = resolve(String(cwd || '.'));
  const taskName = String(task || '').trim();
  if (!taskName) return Promise.reject(new TypeError('git worker task name is required'));
  const processTask = PROCESS_TASKS.has(taskName);
  const taskMutatesRepository = taskName !== 'inspect-git-index-lock' && !processTask;
  const timeout = Math.max(100, Number(options.timeout) || 30_000);
  const context = jobContext(normalizedCwd, [`task:${taskName}`], options);
  context.timeout = timeout;
  const id = nextId++;
  spawnCount += 1;
  recordSpawnLabel(context);
  // #7617 — one record per dispatched job, opened while the caller is still on
  // this stack (the worker runs on another thread, where the stack is gone) and
  // closed when the job settles.
  const traceHandle = beginGitSpawn({
    argv: [`task:${taskName}`],
    cwd: normalizedCwd,
    phase: 'job',
    id,
    label: context.label,
    serviceClass: normalizeGitServiceClass(options.serviceClass, { lane: normalizeLane(options.lane) }),
    timeoutMs: timeout,
  });
  const promise = new Promise((resolveJob, rejectJob) => {
    // A process task (killing a helper's process tree) has no repository, the
    // same rule execGitInWorker applies to command launches. Keyed by cwd it
    // took Orbit's own repository slot: on 2026-11-27 23:57-00:07 every
    // windows-process-inspector reap queued behind 6-9 orbit-repository jobs
    // for 30-62 s and then held that slot for its 5 s budget, while
    // orbit_register_completion's Git calls waited behind it past the 90 s MCP
    // timeout.
    const repository = processTask ? `process:${id}` : requestedRepositoryKey(normalizedCwd, options);
    const job = {
      ...context,
      id,
      gitSpawnTrace: traceHandle ? { caller: traceHandle.base.caller } : null,
      queuedAtMs: Date.now(),
      queueDepthAheadAtEnqueue: queued.filter(candidate => candidate && pending.has(candidate.id)).length,
      pendingDepthAheadAtEnqueue: pending.size,
      repositoryQueueDepthAheadAtEnqueue: [...pending.values()].filter(candidate => candidate.repositoryKey === repository).length,
      repositoryKey: repository,
      lane: normalizeLane(options.lane),
      serviceClass: normalizeGitServiceClass(options.serviceClass, { lane: normalizeLane(options.lane) }),
      mutating: taskMutatesRepository,
      skipMainThreadLockDiagnostics: options.skipMainThreadLockDiagnostics === true,
      task: { name: taskName, payload },
      workerIndex: null,
      timer: null,
      reject: rejectJob,
      resolve: resolveJob,
      workerOptions: { encoding: 'utf8', timeout },
    };
    pending.set(id, job);
    queued.push(job);
    peakQueueBacklog = Math.max(peakQueueBacklog, queued.length);
    dispatchQueued();
  }).then((workerResult) => {
    const result = decorateGitLockFailureResult(normalizedCwd, workerResult);
    // Mutation tasks may integrate, land, discard, or clear a blocking lock.
    // The index-lock inspector is explicitly read-only and must not churn the
    // repository observation cache each time the fleet health monitor runs.
    if (taskMutatesRepository) {
      invalidateGitObservations(normalizedCwd, `worker-task:${taskName}`);
      if (/(?:integrat|publish|finalize|rebuild|merge)/.test(taskName)) emitGitMutation(normalizedCwd, [`task:${taskName}`]);
    }
    return result;
  });
  if (traceHandle) {
    promise.then(
      result => endGitSpawn(traceHandle, { status: result?.status }),
      error => endGitSpawn(traceHandle, { status: -1, error: error?.message }),
    );
  }
  return runBootIoOperation(
    `git-worker-task:${String(options.label || taskName)}`,
    () => observeRejection(promise, context),
  );
}

function cacheKey(cwd, fact) {
  return `${projectKey(cwd)}\0${fact}`;
}

function invalidateFacts(cwd) {
  const prefix = `${projectKey(cwd)}\0`;
  for (const key of factCache.keys()) {
    if (key.startsWith(prefix)) factCache.delete(key);
  }
}

function updateFactCache(cwd, args, result) {
  if (result?.status !== 0 || typeof result.stdout !== 'string') return;
  const value = result.stdout.trim();
  if (args.length === 2 && args[0] === 'rev-parse' && args[1] === 'HEAD') {
    touchMapEntry(factCache, cacheKey(cwd, 'head'), { value, expires: Date.now() + FACT_TTL_MS });
  }
  if (args.length === 3 && args[0] === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') {
    touchMapEntry(factCache, cacheKey(cwd, 'branch'), { value, expires: Date.now() + FACT_TTL_MS });
  }
  evictMapToSize(factCache, memoryPressureMaxEntries(FACT_CACHE_MAX));
}

export function getCachedGitFact(cwd, fact) {
  const key = cacheKey(cwd, fact);
  const cached = factCache.get(key);
  if (!cached || cached.expires <= Date.now()) {
    if (cached) factCache.delete(key);
    return null;
  }
  touchMapEntry(factCache, key, cached);
  return cached.value;
}

function runGitInWorkerUnbudgeted(cwd, args, options = {}) {
  // #8468 — a non-git launch rides the same worker but none of the repository
  // bookkeeping below (fact cache, read coalescing, mutation invalidation,
  // lock decoration) describes it, so each is skipped for `command` jobs.
  const command = workerCommand(options);
  const execution = command ? null : resolveGitExecution(options.env);
  const normalizedCwd = resolve(String(cwd || '.'));
  const normalizedArgs = Array.from(args || [], arg => String(arg));
  const mutatesRepository = !command && gitArgsMutateRepository(normalizedArgs);
  if (mutatesRepository) {
    readEpoch += 1;
  }
  const context = jobContext(normalizedCwd, normalizedArgs, options);
  const fact = command ? null : normalizedArgs.length === 2
    && normalizedArgs[0] === 'rev-parse'
    && normalizedArgs[1] === 'HEAD'
    ? 'head'
    : normalizedArgs.length === 3
      && normalizedArgs[0] === 'rev-parse'
      && normalizedArgs[1] === '--abbrev-ref'
      && normalizedArgs[2] === 'HEAD'
      ? 'branch'
      : null;
  const inFlightKey = fact ? cacheKey(normalizedCwd, fact) : null;
  if (inFlightKey && inFlightFacts.has(inFlightKey)) {
    return inFlightFacts.get(inFlightKey);
  }
  const coalesceKey = fact || command ? null : readCoalesceKey(normalizedCwd, normalizedArgs, options);
  if (coalesceKey && inFlightReads.has(coalesceKey)) {
    coalescedReadCount += 1;
    return inFlightReads.get(coalesceKey);
  }
  // User-requested updates must settle from the child's exit, including slow
  // LFS filters. Zero disables both the worker deadline and parent watchdog.
  const timeout = options.waitForExit === true ? 0 : Math.max(100, Number(options.timeout) || 30_000);
  context.timeout = timeout;
  const id = nextId++;
  spawnCount += 1;
  recordSpawnLabel(context);
  // #7617 — opened after the fact-cache and coalescing early returns above, so a
  // call that was answered from cache or shared with an in-flight read is not
  // recorded as a spawn. Closed on settle, on both outcomes.
  const traceHandle = command ? null : beginGitSpawn({
    argv: normalizedArgs,
    cwd: normalizedCwd,
    phase: 'job',
    id,
    label: context.label,
    caller: options.__gitSpawnCaller || null,
    // The payload travels on stdin for `git apply` and `cat-file --batch`, so
    // the identity is incomplete without it: two different patches share one
    // argv. Passing it in makes the duplicate key answer the question it
    // claims to.
    input: options.input ?? null,
    serviceClass: normalizeGitServiceClass(options.serviceClass, { lane: normalizeLane(options.lane) }),
    timeoutMs: timeout,
  });
  const promise = new Promise((resolveJob, rejectJob) => {
    // A process launch has no repository, so it must not serialize behind
    // (or hold back) Git work that happens to share its cwd.
    const repository = command ? `process:${id}` : requestedRepositoryKey(normalizedCwd, options);
    const job = {
      ...context,
      id,
      gitSpawnTrace: traceHandle ? { caller: traceHandle.base.caller } : null,
      queuedAtMs: Date.now(),
      queueDepthAheadAtEnqueue: queued.filter(candidate => candidate && pending.has(candidate.id)).length,
      pendingDepthAheadAtEnqueue: pending.size,
      repositoryQueueDepthAheadAtEnqueue: [...pending.values()].filter(candidate => candidate.repositoryKey === repository).length,
      repositoryKey: repository,
      lane: normalizeLane(options.lane),
      serviceClass: normalizeGitServiceClass(options.serviceClass, { lane: normalizeLane(options.lane) }),
      mutating: mutatesRepository,
      skipMainThreadLockDiagnostics: options.skipMainThreadLockDiagnostics === true,
      workerIndex: null,
      timer: null,
      reject: rejectJob,
      resolve: resolveJob,
      workerOptions: {
        encoding: options.encoding || 'utf8',
        // The worker's own process.env is a startup snapshot; a launch must see
        // the parent's current environment, as the in-process call did.
        env: command ? { ...(options.env || process.env) } : execution.env,
        input: options.input,
        discardStdout: options.discardStdout === true,
        discardStderr: options.discardStderr === true,
        maxBuffer: options.maxBuffer,
        timeout,
        windowsHide: options.windowsHide,
        ...(command ? { command, shell: options.shell === true } : {}),
      },
    };
    pending.set(id, job);
    queued.push(job);
    peakQueueBacklog = Math.max(peakQueueBacklog, queued.length);
    dispatchQueued();
  }).then((workerResult) => {
    const result = command ? workerResult : decorateGitLockFailureResult(normalizedCwd, workerResult);
    if (result?.error?.code === 'ETIMEDOUT') {
      const job = { ...context };
      const error = decorateTimeoutError(result.error, job, timeout);
      result.error = {
        ...result.error,
        message: error.message,
        code: error.code,
        args: error.args,
        cwd: error.cwd,
        label: error.label,
        timeout: error.timeout,
      };
      logTimeout(job, timeout, result.error);
    }
    if (command) return result;
    updateFactCache(normalizedCwd, normalizedArgs, result);
    if (mutatesRepository) {
      invalidateFacts(normalizedCwd);
      // Announced even when the command failed: a half-applied stash or
      // checkout still leaves derived caches describing a state that is gone.
      invalidateGitObservations(normalizedCwd, `mutation:${normalizedArgs[0] || 'git'}`);
      emitGitMutation(normalizedCwd, normalizedArgs);
    }
    return result;
  });
  if (traceHandle) {
    promise.then(
      result => endGitSpawn(traceHandle, { status: result?.status }),
      error => endGitSpawn(traceHandle, { status: -1, error: error?.message }),
    );
  }
  if (inFlightKey) {
    inFlightFacts.set(inFlightKey, promise);
    const clearInFlight = () => {
      if (inFlightFacts.get(inFlightKey) === promise) inFlightFacts.delete(inFlightKey);
    };
    promise.then(clearInFlight, clearInFlight);
  }
  const observed = observeRejection(promise, context);
  if (coalesceKey) {
    inFlightReads.set(coalesceKey, observed);
    const clearRead = () => {
      if (inFlightReads.get(coalesceKey) === observed) inFlightReads.delete(coalesceKey);
    };
    observed.then(clearRead, clearRead);
  }
  return observed;
}

// Classes whose answer is identical for every linked worktree of one
// repository. Everything else keeps a per-worktree scope, because HEAD, the
// index and the checked-out branch differ between worktrees that share an
// object database.
const REPOSITORY_WIDE_EVIDENCE_CLASSES = new Set([
  GIT_EVIDENCE_CLASSES.REMOTE_REF,
  GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG,
  GIT_EVIDENCE_CLASSES.LOCAL_OBJECT,
]);

/**
 * #7188 — take one read-only Git observation, sharing it with every
 * semantically identical request already running or recently taken.
 *
 * The caller must declare what it is doing (`subsystem`), what it is asking
 * (`operationLabel`, `evidenceClass`) and how fresh the answer has to be. Every
 * correctness-affecting input is folded into the identity by
 * `describeObservation`; when equivalence cannot be established the read simply
 * runs on its own. This never returns a verdict and never decides completion —
 * it returns what Git said, plus how old that answer is.
 */
export function observeGitRead(descriptor = {}) {
  const {
    cwd,
    args,
    subsystem,
    attempt = null,
    operationLabel = null,
    evidenceClass,
    remote = null,
    ref = null,
    candidateCommit = null,
    worktreeScope,
    freshness = null,
    maxAgeMs = null,
    retain = true,
    authIdentity = null,
    serviceClass,
    ...gitOptions
  } = descriptor;
  const normalizedCwd = resolve(String(cwd || '.'));
  const normalizedArgs = Array.from(args || [], value => String(value));
  const operation = gitOperationOf(normalizedArgs);
  const label = gitOptions.label
    || `${String(subsystem || 'unknown')}:${String(operationLabel || operation || 'git')}`;
  const scope = worktreeScope !== undefined
    ? worktreeScope
    : REPOSITORY_WIDE_EVIDENCE_CLASSES.has(evidenceClass) ? 'repository' : projectKey(normalizedCwd);
  // #7617 — this call is the last point where the subsystem that asked is on
  // the stack. The observation cache may dispatch the read asynchronously, and
  // the executor runs it on another thread entirely, so the caller is captured
  // here and carried forward; capturing it later would report the cache's own
  // frame for every observation and attribute nothing.
  const tracedCaller = gitSpawnTraceEnabled() ? captureGitCaller() : null;
  const execute = () => runGitInWorker(normalizedCwd, normalizedArgs, {
    ...gitOptions,
    label,
    serviceClass,
    __gitSpawnCaller: tracedCaller?.caller || null,
  });
  return gitObservationCache.observe({
    subsystem,
    attempt,
    operationLabel,
    operation,
    evidenceClass,
    args: normalizedArgs,
    repositoryIdentity: canonicalRepositoryIdentity(normalizedCwd),
    worktreeScope: scope,
    remote,
    ref,
    candidateCommit,
    input: gitOptions.input,
    encoding: gitOptions.encoding,
    authIdentity,
    environmentIdentity: environmentPartitionIdentity(gitOptions.env, { baseEnv: process.env }),
    freshness,
    maxAgeMs,
    retain,
  }, execute);
}

export function runGitInWorker(cwd, args, options = {}) {
  options = attributedGitOptions(options);
  const operationName = `git-worker:${String(options.label || args?.[0] || 'git')}`;
  return runBootIoOperation(operationName, () => runGitInWorkerUnbudgeted(cwd, args, options));
}

/**
 * Submit non-interactive Git work to the server's I/O governor.  Admission is
 * deliberately delegated wholesale: the executor remains responsible only for
 * off-thread execution once the governor selects this job.
 */
export function runGitJob(descriptor = {}) {
  const {
    label,
    cwd,
    args,
    scope,
    priority,
    coalesceKey,
    allowDuringHeavyOp,
    resourceType = 'git',
    interactive = false,
    ...workerOptions
  } = descriptor;
  if (!label || !cwd || !Array.isArray(args)) {
    return Promise.reject(new TypeError('runGitJob requires label, cwd, and args'));
  }
  if (resourceType !== 'git') {
    return Promise.reject(new TypeError('runGitJob only accepts resourceType "git"'));
  }
  if (interactive) {
    return Promise.reject(new Error('interactive Git must not use the maintenance broker'));
  }
  const execute = () => runGitInWorker(cwd, args, { ...workerOptions, label }).then((result) => {
    const predicate = gitPredicateResult(args, result);
    if (predicate !== null) {
      emitGitExecutorLog(`[git-executor] PREDICATE ${contextText(jobContext(cwd, args, { label }))} result=${predicate} status=${result.status}`);
    }
    return result;
  });
  if (String(process.env.ORBIT_GIT_BROKER || '').toLowerCase() === 'off') return execute();
  return configuredGitJobGovernor().run(String(label), execute, {
    scope,
    priority,
    coalesceKey,
    coalesce: Boolean(coalesceKey),
    allowDuringHeavyOp,
    resourceType,
  });
}

export function execGitInWorker(cwd, args, options = {}) {
  options = attributedGitOptions(options);
  const context = jobContext(cwd, args, options);
  context.timeout = Math.max(100, Number(options.timeout) || 30_000);
  const promise = (async () => {
    const result = await runGitInWorker(cwd, args, options);
    if (result.status === 0) return { stdout: result.stdout, stderr: result.stderr };
    const bufferOutput = options.encoding === 'buffer';
    const error = new Error(
      result.error?.message
      || (!bufferOutput && result.stderr)
      || `${context.command || 'git'} exited with status ${result.status}`,
    );
    error.code = result.error?.code || result.status;
    error.status = result.status;
    if (context.command) {
      // execFile's error vocabulary, for the callers that read it.
      error.killed = result.error?.code === 'ETIMEDOUT';
      error.signal = result.signal || null;
    }
    if (!bufferOutput) {
      error.stdout = result.stdout;
      error.stderr = result.stderr;
    }
    error.args = [...context.args];
    error.cwd = context.cwd;
    error.label = context.label;
    error.timeout = context.timeout;
    if (result.error?.timeoutLogged) error.timeoutLogged = true;
    throw error;
  })();
  return observeRejection(promise, context);
}

/**
 * #8468 — launch a non-git program from the worker pool. Starting a process
 * blocks the calling thread until the OS has created it (0.5-1.7s under memory
 * pressure on 11/05), so the main thread must never be the one to start it. The
 * managed-child-process policy still applies inside the worker.
 *
 * Mirrors execFile's contract: resolves { stdout, stderr }; rejects with
 * code/stdout/stderr/killed/signal. A caller that passes no timeout keeps
 * execFile's wait-for-exit behaviour rather than the executor's 30s default.
 */
export function execCommandInWorker(command, args, options = {}) {
  const timeout = Number(options.timeout);
  return execGitInWorker(options.cwd || process.cwd(), args, {
    ...options,
    command: String(command || ''),
    ...(timeout > 0 ? {} : { waitForExit: true }),
  });
}

export async function refreshGitFacts(cwd) {
  const [head, branch] = await Promise.all([
    runGitInWorker(cwd, ['rev-parse', 'HEAD'], { timeout: 5_000 }),
    runGitInWorker(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 }),
  ]);
  return {
    head: head.status === 0 ? String(head.stdout || '').trim() : null,
    branch: branch.status === 0 ? String(branch.stdout || '').trim() : null,
  };
}

export function gitExecutorDiagnostics() {
  const pendingJobs = [...pending.values()];
  const queuedJobs = queued.filter(job => job && pending.has(job.id));
  const activeJobs = pendingJobs.filter(job => Number.isInteger(job.workerIndex));
  const commandKey = job => String(job?.args?.[0] || (job?.task?.name ? `task:${job.task.name}` : 'unknown'));
  const labelKey = job => String(job?.label || 'unknown');
  const oldestQueuedAtMs = pendingJobs.reduce(
    (oldest, job) => Math.min(oldest, Number(job?.queuedAtMs) || Date.now()),
    Date.now(),
  );
  return {
    poolSize: POOL_SIZE,
    runningWorkers: workers.filter(Boolean).length,
    pending: pending.size,
    queued: queued.length,
    spawnCount,
    spawnCountByLabel: Object.fromEntries(spawnCountByLabel),
    gitProcessesStarted: [...gitProcessStartsByLabel.values()].reduce((total, count) => total + count, 0),
    gitProcessesStartedByLabel: Object.fromEntries(gitProcessStartsByLabel),
    gitProcessesLastMinute: gitProcessStarts.length,
    gitProcessesLastMinuteByLabel: gitProcessStartsLastMinuteByLabel(),
    cachedFacts: factCache.size,
    inFlightFacts: inFlightFacts.size,
    inFlightReads: inFlightReads.size,
    coalescedReadCount,
    oldestPendingAgeMs: pendingJobs.length ? Math.max(0, Date.now() - oldestQueuedAtMs) : 0,
    // #7188 — queued, executed, cached and coalesced observations are counted
    // separately so a drop in Git traffic can be attributed rather than
    // assumed, and so "background is being held back" is distinguishable from
    // "background is starving".
    observations: gitObservationCache.metrics(),
    serviceClasses: {
      queued: summarizeServiceClasses(queuedJobs, Date.now()),
      active: summarizeServiceClasses(activeJobs, Date.now()),
      backgroundYields: backgroundYieldCount,
      backgroundStarvationAdmissions,
      backgroundStarvationCeilingMs: BACKGROUND_STARVATION_CEILING_MS,
    },
    queueWaitP95Ms: percentile(queueWaitSamplesMs, 0.95),
    queueWaitP50Ms: percentile(queueWaitSamplesMs, 0.5),
    queueWaitP95MsByServiceClass: Object.fromEntries(
      [...queueWaitSamplesByServiceClass.entries()].map(([name, samples]) => [name, percentile(samples, 0.95)]),
    ),
    queueWaitSamples: queueWaitSamplesMs.length,
    peakQueueBacklog,
    pendingByLabel: groupedCounts(pendingJobs, labelKey),
    queuedByLabel: groupedCounts(queuedJobs, labelKey),
    activeByLabel: groupedCounts(activeJobs, labelKey),
    pendingByCommand: groupedCounts(pendingJobs, commandKey),
    queuedByCommand: groupedCounts(queuedJobs, commandKey),
    workerLoads: workers.map((worker, index) => ({
      index,
      pending: workerLoad(index),
      running: Boolean(worker),
    })),
    drainingRepositories: drainingRepositories.size,
  };
}

export async function resetGitExecutorForTests() {
  for (let index = 0; index < workers.length; index += 1) {
    const worker = workers[index];
    workers[index] = null;
    if (worker) await worker.terminate();
  }
  for (const job of pending.values()) {
    clearTimeout(job.timer);
    job.reject(new Error('git executor reset'));
  }
  pending.clear();
  queued.length = 0;
  factCache.clear();
  inFlightFacts.clear();
  inFlightReads.clear();
  drainingRepositories.clear();
  readEpoch = 0;
  coalescedReadCount = 0;
  queueWaitSamplesMs.length = 0;
  queueWaitSamplesByServiceClass.clear();
  peakQueueBacklog = 0;
  backgroundYieldCount = 0;
  backgroundStarvationAdmissions = 0;
  if (deferredDispatchTimer) {
    clearTimeout(deferredDispatchTimer);
    deferredDispatchTimer = null;
  }
  gitObservationCache.reset();
  spawnCount = 0;
  spawnCountByLabel.clear();
  gitProcessStarts.length = 0;
  gitProcessStartsByLabel.clear();
  nextWorkerIndex = 0;
  mutationListeners.clear();
}
