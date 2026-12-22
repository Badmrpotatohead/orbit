// ============================================================================
// Orbit — CLI discovery, executed off the server thread (#7216b)
// ----------------------------------------------------------------------------
// WHAT WAS WRONG. Startup profiles put four discovery helpers near the top of
// the sampled main-thread cost list: `resolveAntigravityCli`,
// `configuredRunnerModel`, `resolveCodexBinary` and `resolveSystemNode`, each
// accumulating roughly 0.8–3.2 seconds. They are all the same shape — walk a
// list of candidate paths, ask each one for `--version`, keep the first that
// answers — and they all ran that walk on the thread serving HTTP.
//
// WHY THE ASYNC VARIANTS DID NOT FIX IT. Several of these already had an
// `...Async` twin built on `execFile`. That removes the wait for the child to
// EXIT; it does not remove process CREATION from the calling thread. On Windows
// CreateProcess runs to completion inline, and a `.cmd` shim resolution is not
// cheap. An async wrapper around a main-thread spawn is pseudo-async: the
// profile looks different and the stall does not move.
//
// WHERE THE WORK GOES NOW. Every probe is submitted to the scan executor
// worker as one `cli-probe` task covering the whole candidate sweep. That
// worker already owns bounded non-Git helper execution, per-child deadlines and
// descendant-process cleanup, so this module adds no new subprocess authority.
// Read-only Git discovery is not here: it belongs to the Git executor, and
// `project-credential-guard.js` submits it there.
//
// WHAT THIS MODULE OWNS.
//   * Candidate lists and PATH-lookup preferences, per CLI, in one reviewable
//     place instead of six near-copies.
//   * An effective-input key. Two lookups share work only when the platform,
//     the candidate paths, the arguments and the probe environment all match,
//     so a configured executable location or a changed environment is a
//     DIFFERENT lookup rather than a cache hit on the wrong answer.
//   * Coalescing. Concurrent lookups for the same key await one probe.
//   * Bounded freshness for BOTH answers. A positive result is reused for five
//     minutes; a negative result for thirty seconds. Negative caching is what
//     bounds retries — without it a missing CLI is re-probed on every request
//     forever, which is the failure mode this work exists to remove — and the
//     bound is what lets a CLI installed while Orbit runs be found.
//   * Explicit invalidation, for the cases a TTL cannot see.
//
// WHAT THIS MODULE REFUSES TO DO. It never invents a path. `unavailable` and
// `pending` are different answers and both are reported as themselves, because
// a caller that turns "not yet known" into "not installed" produces exactly the
// false unavailability this work is meant to prevent. It decides nothing about
// authentication — credentials live in files this module never opens — and it
// never logs a probe's environment.
// ============================================================================

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runScanTaskInWorker } from './scan-executor.js';
import { log } from './logger.js';
import { providerCliCheckAdmission } from './provider-cli-check-policy.js';
import { currentLaunchCapacityObserver, currentLaunchWorkerSignal } from './launch-worker-tasks.js';

// Per candidate. The pre-conversion helpers used 5s and that budget was never
// the complaint; what was wrong was where it was spent.
const PROBE_TIMEOUT_MS = 5_000;
// Whole sweep. A candidate list plus a PATH lookup is small and bounded, but a
// hanging CLI must not hold a discovery open past this.
const DISCOVERY_DEADLINE_MS = 20_000;
const POSITIVE_TTL_MS = 5 * 60_000;
const NEGATIVE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 64;

export const CLI_DISCOVERY_STATE = Object.freeze({
  AVAILABLE: 'available',
  UNAVAILABLE: 'unavailable',
  PENDING: 'pending',
});

const win32 = () => process.platform === 'win32';

/**
 * One entry per CLI Orbit discovers. `candidates(env, home)` returns the paths
 * to try IN ORDER; the first that exits 0 wins. Keeping the order identical to
 * the helpers this replaced matters: on Windows the extensionless npm shim is a
 * silent no-op under pwsh, so a list that finds it first finds a broken answer.
 */
export const CLI_DISCOVERY_TARGETS = Object.freeze({
  antigravity: Object.freeze({
    label: 'antigravity',
    logPrefix: '[antigravity]',
    missingMessage: 'agy CLI not found. Install Antigravity (agy.exe) or add it to PATH.',
    candidates: (env) => (win32()
      ? [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'), 'agy.exe', 'agy']
      : ['agy']),
    args: ['--version'],
    // The version banner is the key the agy model list is cached under
    // (antigravity-model-resolution.js passes it as `keyInputs`). Keeping it
    // here costs nothing: the probe already runs, and captureStdout only
    // decides whether its stdout travels with the resolved path.
    captureStdout: true,
  }),
  // `agy models` — the ids the installed agy build will actually launch with
  // `--model`. Read here, in the scan executor worker, rather than in the
  // launch path, so no subprocess runs on the server thread.
  //
  // Measured 2026-09-17 on this machine (agy 1.2.5): 58,305ms on the first
  // call after startup — agy fetches the list from the network — then 1,074ms
  // and 4,787ms warm. The per-candidate timeout covers the measured cold case;
  // the whole-sweep deadline sits above it so the probe's own honest
  // `unavailable` result is what a caller sees, not a mid-flight abort.
  // Positive results are cached for the module's 5-minute window, so a warm
  // refetch (1–5s) is the normal cost and a vendor model-line change is visible
  // within 5 minutes.
  agyModels: Object.freeze({
    label: 'agy-models',
    logPrefix: '[antigravity]',
    missingMessage: 'agy did not report its model list',
    candidates: (env) => (win32()
      ? [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'), 'agy.exe', 'agy']
      : ['agy']),
    args: ['models'],
    timeoutMs: 60_000,
    deadlineMs: 75_000,
    captureStdout: true,
  }),
  grok: Object.freeze({
    label: 'grok',
    logPrefix: '[grok]',
    missingMessage: 'grok CLI not found. Install Grok (grok.exe) or add it to PATH.',
    candidates: (env, home) => (win32()
      ? [
          join(home, '.grok', 'bin', 'grok.exe'),
          env.USERPROFILE && join(env.USERPROFILE, '.grok', 'bin', 'grok.exe'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'grok', 'bin', 'grok.exe'),
          'grok.exe',
          'grok',
        ]
      : [join(home, '.grok', 'bin', 'grok'), 'grok']),
    args: ['--version'],
  }),
  codex: Object.freeze({
    label: 'codex',
    logPrefix: '[codex]',
    missingMessage: 'CLI binary not found',
    // Real executables first, shims second. A .exe needs no shell, so it is both
    // cheaper to probe and immune to the shell-spawn failure mode that a .cmd
    // shim depends on. Ordering it first means a broken shell path degrades to
    // "slower" rather than "CLI not found".
    candidates: (env) => (win32()
      ? [
          env.APPDATA && join(env.APPDATA, 'npm', 'codex.exe'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'codex.exe'),
          'codex.exe',
          env.APPDATA && join(env.APPDATA, 'npm', 'codex.cmd'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'codex.cmd'),
          'codex.cmd',
        ]
      : ['/usr/local/bin/codex', '/opt/homebrew/bin/codex']),
    args: ['--version'],
    // Same PATHEXT preference the pre-conversion resolver applied: prefer a
    // launchable shim over the extensionless one.
    pathLookup: Object.freeze({ name: 'codex', preferPattern: '\\.(cmd|exe|bat)$' }),
  }),
  commandcode: Object.freeze({
    label: 'commandcode',
    logPrefix: '[commandcode]',
    missingMessage: 'Command Code CLI not found. Install commandcode or command-code, or add it to PATH.',
    candidates: (env) => (win32()
      ? [
          env.ORBIT_COMMAND_CODE_BIN,
          env.APPDATA && join(env.APPDATA, 'npm', 'commandcode.exe'),
          env.APPDATA && join(env.APPDATA, 'npm', 'commandcode.cmd'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'commandcode.exe'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'commandcode.cmd'),
          'commandcode.exe', 'commandcode.cmd',
          env.APPDATA && join(env.APPDATA, 'npm', 'command-code.exe'),
          env.APPDATA && join(env.APPDATA, 'npm', 'command-code.cmd'),
          'command-code.exe', 'command-code.cmd',
        ]
      : [env.ORBIT_COMMAND_CODE_BIN, '/usr/local/bin/commandcode', '/opt/homebrew/bin/commandcode', 'commandcode', 'command-code']),
    args: ['--version'],
    pathLookup: Object.freeze({ name: 'commandcode', preferPattern: '\\.(cmd|exe|bat)$' }),
  }),
  commandcodeModels: Object.freeze({
    label: 'commandcode-models',
    logPrefix: '[commandcode]',
    missingMessage: 'Command Code did not report its model list',
    candidates: (env) => (win32()
      ? [
          env.ORBIT_COMMAND_CODE_BIN,
          env.APPDATA && join(env.APPDATA, 'npm', 'commandcode.exe'),
          env.APPDATA && join(env.APPDATA, 'npm', 'commandcode.cmd'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'commandcode.exe'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'commandcode.cmd'),
          'commandcode.exe', 'commandcode.cmd',
          env.APPDATA && join(env.APPDATA, 'npm', 'command-code.exe'),
          env.APPDATA && join(env.APPDATA, 'npm', 'command-code.cmd'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'command-code.exe'),
          env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm', 'command-code.cmd'),
          'command-code.exe', 'command-code.cmd',
        ]
      : [env.ORBIT_COMMAND_CODE_BIN, '/usr/local/bin/commandcode', '/opt/homebrew/bin/commandcode', 'commandcode', 'command-code']),
    args: ['--no-auto-update', '--list-models'],
    captureStdout: true,
    pathLookup: Object.freeze({ name: 'commandcode', preferPattern: '\\.(cmd|exe|bat)$' }),
  }),
  systemNode: Object.freeze({
    label: 'system-node',
    logPrefix: '[node]',
    missingMessage: 'system node.exe not found — JS CLI entrypoints may fail under Electron',
    // Absolute paths only: callers spawn it AND pin it in Codex hook trust,
    // which refuses a relative path. A bare 'node.exe' candidate used to sit
    // here; once the absolute probe failed under load it answered through
    // PATH as the literal string "node.exe", and every Codex launch in the
    // next five minutes ran headless (#8031, observed 2026-10-05 17:43).
    // `where node` below covers PATH and returns the full path.
    candidates: (env) => (win32()
      ? [
          env.ProgramFiles && join(env.ProgramFiles, 'nodejs', 'node.exe'),
          env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe'),
        ]
      : ['/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node']),
    args: ['--version'],
    pathLookup: Object.freeze({ name: 'node', preferPattern: '\\.(exe|cmd)$' }),
    providerCli: false,
  }),
  // Not a binary hunt: OpenCode's resolved configuration, which is the
  // authority for its default model when no global config file answers. The
  // pre-conversion lookup ran `execFileSync('opencode', ['debug','config'])`
  // straight from a request handler.
  opencodeConfig: Object.freeze({
    label: 'opencode-config',
    logPrefix: '[opencode]',
    missingMessage: 'opencode CLI did not report a resolved config',
    candidates: () => ['opencode'],
    args: ['debug', 'config'],
    timeoutMs: 2_000,
    captureStdout: true,
    // #8555. A failed read of OpenCode's config is the ANSWER for this target,
    // not missing-installation evidence (`opencode` above owns that), so it
    // takes the ordinary negative TTL like any other unavailable result.
    // Without it, a probe that exceeded the 2s bound on a loaded machine was
    // never cached: every peek re-spawned `opencode debug config`, each
    // timeout ran a `taskkill /T` tree kill (a full Win32_Process WMI scan),
    // and the extra load kept the next probe over the bound. Measured on
    // ChrisPC 2026-11-19: `probe-failed:ETIMEDOUT` every ~2s, 225 in one hour,
    // WmiPrvSE at 64-75% CPU, gone when Orbit closed.
    cacheProbeFailure: true,
  }),
  // Check for the executable before asking it to print resolved config. The
  // model picker can request that config repeatedly while OpenCode is absent;
  // keeping installation evidence as its own cached discovery avoids spawning
  // a doomed `debug config` process on each negative-cache refresh.
  opencode: Object.freeze({
    label: 'opencode',
    logPrefix: '[opencode]',
    missingMessage: 'opencode CLI not found',
    candidates: () => ['opencode'],
    args: ['--version'],
  }),
  // #7628 — `opencode models`: the model list an OpenCode Go tier offers.
  //
  // Same CLI, same answer shape as `opencodeConfig` above, so the candidate is the
  // same bare name: this module gets one answer to "where is opencode", and the
  // harness probe (agent-harness-runtime.js) remains the authority on whether it is
  // installed at all. When this probe cannot answer, runner-model-catalog.js reads
  // OpenCode's own models.json through the reader #7612 already built — the same
  // catalogue, so no second authority is created by a silent gap here.
  //
  // The list is printed for every provider OpenCode can reach, and Orbit keeps only
  // the `opencode-go/` entries. Timeouts match `agyModels`: the first call after
  // startup refreshes the catalogue over the network, and a vendor model-line change
  // must be visible within the module's five-minute positive window.
  opencodeModels: Object.freeze({
    label: 'opencode-models',
    logPrefix: '[opencode]',
    missingMessage: 'opencode did not report its model list',
    candidates: () => ['opencode'],
    args: ['models'],
    timeoutMs: 60_000,
    deadlineMs: 75_000,
    captureStdout: true,
  }),
});

// Built-ins plus anything registered later. The registry is a map rather than
// the frozen object above so a target can be defined at runtime — which is
// what the tests use to inject a slow, missing, malformed or hanging CLI
// without asking the operator to install one.
const targets = new Map(Object.entries(CLI_DISCOVERY_TARGETS));

/**
 * Define or replace a discovery target.
 *
 * Replacing a target does NOT reuse what the previous definition discovered:
 * its candidates and arguments are part of the effective-input key, so a new
 * definition is a new question with its own cache row.
 */
export function defineCliDiscoveryTarget(id, definition) {
  const key = String(id || '').trim();
  if (!key) throw new TypeError('a CLI discovery target needs an id');
  if (typeof definition?.candidates !== 'function') {
    throw new TypeError(`CLI discovery target '${key}' needs a candidates(env, home) function`);
  }
  targets.set(key, Object.freeze({
    // Preserve the same system-tool declaration the built-in targets use.
    // Temporary-config tests must still be able to run local fixture scripts.
    providerCli: definition.providerCli !== false,
    label: definition.label || key,
    logPrefix: definition.logPrefix || `[${key}]`,
    missingMessage: definition.missingMessage || `${key} not found`,
    candidates: definition.candidates,
    args: Object.freeze([...(definition.args || ['--version'])]),
    pathLookup: definition.pathLookup || null,
    timeoutMs: definition.timeoutMs || null,
    deadlineMs: definition.deadlineMs || null,
    captureStdout: definition.captureStdout === true,
    cacheProbeFailure: definition.cacheProbeFailure === true,
  }));
  return key;
}

const cache = new Map();
const inFlight = new Map();
let discoveriesStarted = 0;
let discoveriesCoalesced = 0;
let cacheHits = 0;
let invalidations = 0;

function targetOrThrow(targetId) {
  const target = targets.get(targetId);
  if (!target) throw new TypeError(`unknown CLI discovery target '${String(targetId)}'`);
  return target;
}

/**
 * A `.cmd` shim cannot be spawned directly by Node 18.20+ without a shell. Only
 * the hardcoded candidate list reaches this, never user input.
 */
function candidateNeedsShell(candidate) {
  return win32() && /\.(cmd|bat)$/i.test(String(candidate));
}

function dedupeCandidates(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value) continue;
    const key = win32() ? String(value).toLowerCase() : String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(String(value));
  }
  return out;
}

/**
 * The effective inputs of one lookup, and the key derived from them.
 *
 * The key is the whole point of the coalescing and caching contract: same key
 * means the same question, so sharing an answer is correct; a different
 * configured path, a different HOME, a different PATH or a different platform
 * produces a different key and therefore its own probe. The environment is
 * folded into a digest rather than stored, so no value from it can reach a
 * cache key, a diagnostic or a log line.
 */
export function cliDiscoveryPlan(targetId, { env = process.env, home = homedir(), executablePath = null, keyInputs = [] } = {}) {
  const target = targetOrThrow(targetId);
  const candidates = executablePath
    ? [String(executablePath)]
    : dedupeCandidates(target.candidates(env, home));
  const args = [...(target.args || ['--version'])];
  const pathLookup = executablePath ? null : (target.pathLookup || null);
  // PATH decides what a bare `codex` or a PATH lookup resolves to, so it is
  // part of the question even though it is not part of the candidate list.
  const environmentDigest = createHash('sha256')
    .update(String(env.PATH || env.Path || ''))
    .update(' ')
    .update(String(env.PATHEXT || ''))
    .update(' ')
    .update(String(home || ''))
    .digest('hex')
    .slice(0, 16);
  // A caller-supplied input that is not reachable from the environment — the
  // agy model list is cached per `agy --version`, and an upgraded CLI in the
  // same location is otherwise invisible to the key. Same contract as every
  // other effective input: a different value is a different question, and its
  // answer gets its own cache row rather than a stale hit.
  const extraInputs = (Array.isArray(keyInputs) ? keyInputs : []).map(String);
  const key = createHash('sha256')
    .update(JSON.stringify({
      targetId,
      platform: process.platform,
      candidates,
      args,
      pathLookup,
      environmentDigest,
      extraInputs,
    }))
    .digest('hex')
    .slice(0, 32);
  return { targetId, target, candidates, args, pathLookup, environmentDigest, extraInputs, key };
}

function ttlFor(entry) {
  return entry.state === CLI_DISCOVERY_STATE.AVAILABLE ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
}

function isFresh(entry, now = Date.now()) {
  return !!entry && (now - entry.resolvedAt) < ttlFor(entry);
}

function rememberEntry(entry) {
  cache.set(entry.cacheKey, entry);
  // Bounded, and evicting the oldest insertion is enough: this map holds one
  // row per (target, effective configuration) and turns over only when the
  // environment does.
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry;
}

function settledResult(entry) {
  return Object.freeze({
    targetId: entry.targetId,
    state: entry.state,
    path: entry.path,
    stdout: entry.stdout,
    reason: entry.reason,
    resolvedAt: entry.resolvedAt,
    fresh: isFresh(entry),
    attempts: entry.attempts,
    cancelled: entry.cancelled,
    probeStarted: entry.probeStarted,
    scanCapacityWaitMs: entry.scanCapacityWaitMs,
  });
}

function pendingResult(targetId, reason) {
  return Object.freeze({
    targetId,
    state: CLI_DISCOVERY_STATE.PENDING,
    path: null,
    stdout: '',
    reason,
    resolvedAt: 0,
    fresh: false,
    attempts: 0,
  });
}

/**
 * Discover one CLI. Resolves to a settled `available` / `unavailable` result;
 * it never resolves to `pending`, because a caller that awaited asked to know.
 *
 * @param {string} targetId          key of CLI_DISCOVERY_TARGETS
 * @param {object} [options]
 * @param {boolean} [options.force]  ignore a fresh cached answer and re-probe
 * @param {string}  [options.executablePath] operator-configured location, which
 *                                   replaces the candidate list and is its own
 *                                   cache key
 * @param {Array}   [options.keyInputs] values that are part of the question but
 *                                   are not reachable from the environment
 *                                   (e.g. a CLI version). Folded into the cache
 *                                   key, so a changed value re-probes.
 * @param {AbortSignal} [options.signal] caller cancellation
 */
export async function discoverCli(targetId, options = {}) {
  const target = targetOrThrow(targetId);
  // Every discovery target is provider-owned unless it explicitly declares
  // otherwise (systemNode). This makes newly registered provider targets
  // fail closed in sandbox mode before the scan worker can spawn their CLI.
  if (target.providerCli !== false) {
    const admission = providerCliCheckAdmission({
      provider: target.provider || targetId,
      action: options.providerCliAction || null,
    });
    if (!admission.allowed) {
      return Object.freeze({
        targetId,
        state: CLI_DISCOVERY_STATE.UNAVAILABLE,
        path: null,
        stdout: '',
        reason: admission.reason,
        resolvedAt: Date.now(),
        fresh: false,
        attempts: 0,
      });
    }
  }
  const plan = cliDiscoveryPlan(targetId, options);
  const now = Date.now();
  const cached = cache.get(plan.key);

  if (!options.force && isFresh(cached, now)) {
    cacheHits += 1;
    return settledResult(cached);
  }

  // Coalesce: one probe answers every concurrent caller with the same effective
  // inputs. `force` joins an in-flight probe rather than starting a second one —
  // a probe that STARTED after this call was made is already fresh enough for it.
  const running = inFlight.get(plan.key);
  const observer = options.onCapacityWait || currentLaunchCapacityObserver();
  if (running) {
    discoveriesCoalesced += 1;
    if (observer) {
      running.observers.add(observer);
      if (running.capacity) observer(running.capacity);
    }
    try { return await running.promise; }
    finally { if (observer) running.observers.delete(observer); }
  }

  // Extend the existing coalesced operation so every waiting launch receives
  // admission evidence, including one that joins after the wait began.
  const active = { observers: new Set(observer ? [observer] : []), capacity: null, promise: null };
  active.promise = executeDiscovery(plan, { ...options, signal: options.signal || currentLaunchWorkerSignal(),
    onCapacityWait: capacity => {
      active.capacity = capacity;
      for (const notify of active.observers) notify(capacity);
    } }).finally(() => { if (inFlight.get(plan.key) === active) inFlight.delete(plan.key); });
  inFlight.set(plan.key, active);
  return active.promise;
}

async function executeDiscovery(plan, options) {
  discoveriesStarted += 1;
  const controller = new AbortController();
  const external = options.signal;
  const forward = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) forward();
    else external.addEventListener('abort', forward, { once: true });
  }
  // Per-target when the target declares its own bound (`agy models` performs a
  // network fetch whose measured cold case is 58s); otherwise the module
  // default. A target's own deadline still has to be a bound, never "unbounded".
  const deadlineMs = Number(plan.target.deadlineMs) > 0 ? Number(plan.target.deadlineMs) : DISCOVERY_DEADLINE_MS;
  const deadline = setTimeout(
    () => controller.abort(new Error(`CLI discovery for ${plan.targetId} exceeded ${deadlineMs}ms`)),
    deadlineMs,
  );
  deadline.unref?.();

  let outcome;
  let probeStarted = false;
  let scanCapacityWaitMs = 0;
  try {
    outcome = await runScanTaskInWorker('cli-probe', {
      candidates: plan.candidates.map(command => ({
        command,
        args: plan.args,
        shell: candidateNeedsShell(command),
      })),
      pathLookup: plan.pathLookup,
      timeoutMs: plan.target.timeoutMs || PROBE_TIMEOUT_MS,
      env: { ...process.env, ...(options.env && options.env !== process.env ? options.env : {}) },
    }, { signal: controller.signal, waitForCapacity: true,
      awaitCancellationAcknowledgement: true,
      onCapacityWait: capacity => {
        if (!capacity.waiting) scanCapacityWaitMs += capacity.durationMs || 0;
        options.onCapacityWait?.(capacity);
      },
      onTaskStarted: info => {
        probeStarted = true;
        options.onCapacityWait?.({ ...info, waiting: false });
      },
    });
  } catch (error) {
    // Cancelled or the worker failed. Either way this is not evidence the CLI
    // is missing, so it is recorded as unavailable with a reason that says so
    // and is not cached as missing installation evidence. It is never a path.
    // Unknown attempt count is distinct from proof of zero attempts. An
    // acknowledged cancellation preserves the worker's actual attempt count.
    outcome = { ok: false, resolved: null, cancelled: controller.signal.aborted,
      attemptCount: error?.scanTask?.attempts ?? (probeStarted ? null : 0), failure: error?.message || String(error) };
  } finally {
    clearTimeout(deadline);
    if (external) external.removeEventListener('abort', forward);
  }

  const resolved = outcome?.resolved || null;
  const probeFailure = outcome?.failure || (outcome?.cancelled ? 'cancelled' : null)
    || (outcome?.attempts || []).find(a => a.code && a.code !== 'ENOENT')?.code;

  const entry = {
    cacheKey: plan.key,
    targetId: plan.targetId,
    state: resolved ? CLI_DISCOVERY_STATE.AVAILABLE : CLI_DISCOVERY_STATE.UNAVAILABLE,
    path: resolved?.path || null,
    stdout: plan.target.captureStdout ? String(resolved?.stdout || '') : '',
    reason: resolved
      ? `resolved:${resolved.via}`
      : (probeFailure ? `probe-failed:${probeFailure}` : 'no-candidate-answered'),
    resolvedAt: Date.now(),
    attempts: Array.isArray(outcome?.attempts) ? outcome.attempts.length : (outcome?.attemptCount ?? (probeStarted ? null : 0)),
    cancelled: outcome?.cancelled === true,
    probeStarted,
    scanCapacityWaitMs,
  };
  // Infrastructure failure is not negative installation evidence (#8017), so
  // installation targets re-probe after one. A target whose failed probe IS its
  // answer (`cacheProbeFailure`, #8555) keeps it for the negative TTL instead;
  // a caller's cancellation is never an answer and is never cached.
  if (resolved || !probeFailure || (plan.target.cacheProbeFailure && !entry.cancelled)) rememberEntry(entry);

  // Paths and exit codes only. A probe's environment is never logged, and a
  // captured stdout (OpenCode's resolved config) is never logged either.
  if (resolved) {
    // Name candidates that lost before the winner: a preferred path that failed
    // under load is otherwise invisible in the log.
    const earlier = (Array.isArray(outcome?.attempts) ? outcome.attempts : []).slice(0, -1)
      .map(a => `${a.command}=${a.code || `exit:${a.status}`}`);
    log(`${plan.target.logPrefix} resolved ${plan.target.label} in worker: ${resolved.path} (via ${resolved.via})${earlier.length ? `; earlier attempts: ${earlier.join(', ')}` : ''}`);
  } else {
    log(`${plan.target.logPrefix} ${plan.target.missingMessage}: ${entry.reason}; attempts=${entry.attempts ?? 'unknown'}; probe_started=${probeStarted ? 1 : 0}; capacity_wait_ms=${Math.round(scanCapacityWaitMs)}; cancelled=${entry.cancelled ? 1 : 0}`);
  }
  return settledResult(entry);
}

/**
 * The answer already known, without waiting and without spawning anything.
 *
 * Returns `pending` when nothing fresh is cached, and starts a background
 * discovery so a later call has an answer. Callers that render availability
 * must keep `pending` distinct from `unavailable`: a synchronous surface that
 * reports "not installed" because discovery has not finished yet is the exact
 * false-unavailability this design refuses.
 */
export function peekCli(targetId, options = {}) {
  const plan = cliDiscoveryPlan(targetId, options);
  const cached = cache.get(plan.key);
  if (isFresh(cached)) {
    cacheHits += 1;
    return settledResult(cached);
  }
  if (!inFlight.has(plan.key)) {
    void discoverCli(targetId, options).catch(() => { /* recorded on the entry */ });
  }
  // A stale entry is still the last thing actually observed. Reporting it as
  // pending would make a known-installed CLI flicker to unknown every five
  // minutes, so the previous answer is returned marked `fresh: false` while the
  // refresh runs, and only a target never observed at all reports `pending`.
  return cached ? settledResult(cached) : pendingResult(targetId, 'discovery-in-progress');
}

/**
 * Forget what was discovered.
 *
 * A changed candidate path or environment already produces a different key, so
 * this exists for what a key cannot see: an operator reinstalling a CLI in the
 * same location, a settings change, or a caller that has just been told the
 * recorded path no longer runs.
 */
export function invalidateCliDiscovery(targetId = null, reason = 'explicit') {
  let removed = 0;
  for (const [key, entry] of cache) {
    if (targetId && entry.targetId !== targetId) continue;
    cache.delete(key);
    removed += 1;
  }
  if (removed) {
    invalidations += removed;
    log(`[cli-discovery] invalidated ${removed} entr${removed === 1 ? 'y' : 'ies'}${targetId ? ` for ${targetId}` : ''} (${reason})`);
  }
  return removed;
}

export function cliDiscoveryDiagnostics() {
  const entries = [];
  for (const entry of cache.values()) {
    entries.push(Object.freeze({
      targetId: entry.targetId,
      state: entry.state,
      // The resolved path is a location, not a secret, and it is the one fact
      // an operator needs when discovery disagrees with what they installed.
      path: entry.path,
      reason: entry.reason,
      ageMs: Date.now() - entry.resolvedAt,
      fresh: isFresh(entry),
    }));
  }
  return Object.freeze({
    discoveriesStarted,
    discoveriesCoalesced,
    cacheHits,
    invalidations,
    inFlight: inFlight.size,
    positiveTtlMs: POSITIVE_TTL_MS,
    negativeTtlMs: NEGATIVE_TTL_MS,
    entries: Object.freeze(entries),
  });
}

export function resetCliDiscoveryForTests() {
  targets.clear();
  for (const [id, definition] of Object.entries(CLI_DISCOVERY_TARGETS)) targets.set(id, definition);
  cache.clear();
  inFlight.clear();
  discoveriesStarted = 0;
  discoveriesCoalesced = 0;
  cacheHits = 0;
  invalidations = 0;
}
