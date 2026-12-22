import { readFileSync } from 'node:fs';

import { LAUNCH_STAGE_MAX_LOAD_MULTIPLIER, systemLoadFactor } from './launch-stage-deadline.js';
import { processCreatedAfterRecord } from './process-recycle-evidence.js';

export const PROCESS_IDENTITY_RESULTS = Object.freeze({
  LIVE_SAME_PROCESS: 'live_same_process',
  DEAD: 'dead',
  PID_REUSED: 'pid_reused',
  UNKNOWN: 'unknown',
});

const PROCESS_STARTED_AT = new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString();
const PROCESS_IDENTITY_TTL_MS = 5_000;
const PROCESS_IDENTITY_CACHE_MAX = 256;
const processIdentityCache = new Map();
const liveChildRegistry = new Map();
let inspectionInvalidator = () => {};

export function setProcessInspectionInvalidator(invalidator) {
  inspectionInvalidator = typeof invalidator === 'function' ? invalidator : () => {};
}

export function _resetProcessIdentityCacheForTests() {
  processIdentityCache.clear();
  liveChildRegistry.clear();
}

export function registerLiveProcessHandle({ pid, registrationToken, child }) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0 || !registrationToken || !child) return false;
  const token = String(registrationToken);
  const previous = liveChildRegistry.get(numeric);
  if (previous && previous.registrationToken !== token) inspectionInvalidator(numeric, 'registration-token-replaced');
  liveChildRegistry.set(numeric, { registrationToken: token, child });
  child.once?.('exit', () => { inspectionInvalidator(numeric, 'child-exit'); unregisterLiveProcessHandle({ pid: numeric, registrationToken: token }); });
  child.once?.('close', () => { inspectionInvalidator(numeric, 'child-close'); unregisterLiveProcessHandle({ pid: numeric, registrationToken: token }); });
  child.once?.('error', () => { inspectionInvalidator(numeric, 'child-error'); unregisterLiveProcessHandle({ pid: numeric, registrationToken: token }); });
  return true;
}

export function unregisterLiveProcessHandle({ pid, registrationToken }) {
  const numeric = Number(pid);
  const current = liveChildRegistry.get(numeric);
  if (!current || (registrationToken != null && current.registrationToken !== String(registrationToken))) return false;
  liveChildRegistry.delete(numeric);
  inspectionInvalidator(numeric, 'process-registry-removal');
  return true;
}

function registeredChildIsLive(entry) {
  if (!entry?.child) return false;
  return entry.child.exitCode == null && entry.child.signalCode == null && entry.child.killed !== true;
}

/**
 * Tier 1, asked directly.
 *
 * While Orbit still holds the OS child handle it created, the OS cannot recycle
 * that pid, so "is this still my process?" is answerable locally, for free, and
 * with certainty -- for THIS boot only. Both a matching run token and a live
 * handle are required; either one alone proves nothing.
 */
export function liveRegisteredProcessHandle({ pid, registrationToken } = {}) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0 || registrationToken == null) return false;
  const registered = liveChildRegistry.get(numeric);
  if (!registered || registered.registrationToken !== String(registrationToken)) return false;
  if (registeredChildIsLive(registered)) return true;
  liveChildRegistry.delete(numeric);
  return false;
}

function cachedProcessIdentity(numeric, nowMs) {
  const hit = processIdentityCache.get(numeric);
  if (hit && nowMs - hit.at < PROCESS_IDENTITY_TTL_MS) return hit.identity;
  if (hit) processIdentityCache.delete(numeric);
  return undefined;
}

function rememberProcessIdentity(numeric, identity, nowMs) {
  if (!identity) return identity; // never cache a failed probe
  if (processIdentityCache.size >= PROCESS_IDENTITY_CACHE_MAX) {
    const oldest = processIdentityCache.keys().next();
    if (!oldest.done) processIdentityCache.delete(oldest.value);
  }
  processIdentityCache.set(numeric, { identity, at: nowMs });
  return identity;
}

export function processStartIdentity(pid = process.pid, { platform = process.platform } = {}) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  if (numeric === process.pid) return `${numeric}:${PROCESS_STARTED_AT}`;
  // Synchronous identity inspection is intentionally limited to Linux's local
  // procfs read. Windows inspection is async and lives in a lazily loaded module.
  if (platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${numeric}/stat`, 'utf8').trim().split(/\s+/);
    return stat[21] ? `${numeric}:${stat[21]}` : null;
  } catch {
    return null;
  }
}

export const PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS = 5_000;

/**
 * How long the OS may take to answer "when did this process start?".
 *
 * This was a hard-coded 5_000 in BOTH platform modules — a fixed wall-clock
 * budget on a machine whose speed is not fixed. Parity round 4 ran 13 concurrent
 * agents with the CPU pinned; a WMI/CIM inspection exceeding 5s there is
 * ordinary, and every timeout returned UNKNOWN for a demonstrably live process.
 * That is the same defect as 640e57425 (launch budgets) one layer down, and the
 * same class as the CIM-timeout-read-as-idle and probe-timeout-read-as-dead bugs
 * before it: a fixed budget under load producing a false conclusion.
 *
 * It reuses `systemLoadFactor()` rather than growing a second load signal —
 * that function already knows os.loadavg() is [0,0,0] on Windows and measures
 * CPU utilization there instead — and the same ceiling, so the probe budget and
 * the launch budgets cannot drift apart.
 *
 * Widening the budget does NOT make an unanswered probe safe; the previous
 * commit did that by removing the one-way `incident` door. This removes the
 * cost: a slow probe now answers instead of burning a whole retry interval.
 *
 * No evidence never widens. An explicit caller budget is that caller's stated
 * truth and is returned untouched, exactly as systemLoadFactor treats an
 * injected loadavg.
 */
export function resolveProcessIdentityProbeTimeoutMs({
  timeoutMs = null,
  loadFactor = null,
  cpuSamples = null,
} = {}) {
  const explicit = Number(timeoutMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const raw = Number(loadFactor);
  const measured = Number.isFinite(raw) && raw > 0
    ? raw
    : systemLoadFactor(cpuSamples ? { cpuSamples } : undefined);
  const bounded = Math.min(LAUNCH_STAGE_MAX_LOAD_MULTIPLIER, Math.max(1, measured));
  return Math.round(PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * bounded);
}

async function inspectProcessStart(pid, options) {
  const platform = options.platform || process.platform;
  if (pid === process.pid && platform === process.platform) {
    return { ok: true, startedAt: PROCESS_STARTED_AT, source: 'current-process' };
  }
  // Resolved once, here, above the platform split: Windows inspects via the
  // inspector host and darwin spawns `ps` per probe, and a saturated Mac blows a
  // fixed budget exactly the way a saturated Windows box does. Neither platform
  // module gets to keep its own private 5s.
  const probeOptions = { ...options, timeoutMs: resolveProcessIdentityProbeTimeoutMs(options) };
  if (typeof options.inspectImpl === 'function') return options.inspectImpl(pid, { ...probeOptions, platform });
  if (platform === 'win32') {
    const loader = options.windowsModuleLoader || (() => import('./process-identity-windows.js'));
    const module = await loader();
    return module.inspectWindowsProcessStart(pid, probeOptions);
  }
  if (platform === 'linux' || platform === 'darwin') {
    const loader = options.posixModuleLoader || (() => import('./process-identity-posix.js'));
    const module = await loader();
    return module.inspectPosixProcessStart(pid, { ...probeOptions, platform });
  }
  return { ok: false, reason: 'unsupported-platform' };
}

/**
 * A process's start time is an immutable fact, but a FAILED probe is not — it
 * only says the inspector could not answer right now. Both outcomes share one
 * cache and one TTL, so a single slow probe (a cold PowerShell inspector host
 * costs ~1.5s on this machine) poisons the entry for the whole TTL: every later
 * lookup reads the cached null and returns instantly WITHOUT re-probing. A
 * caller that retries inside that window is therefore guaranteed to fail again
 * without the inspector ever running a second time.
 *
 * `forceRefresh` skips the cache READ so a deliberate retry actually re-probes.
 * The negative cache is otherwise left alone: it still stops a hot loop from
 * hammering the inspector for a genuinely dead pid.
 */
export async function processStartIdentityAsync(pid = process.pid, options = {}) {
  const numeric = Number(pid);
  // `withDetail` returns { identity, reason } instead of a bare identity. The
  // probe distinguishes 'not-found' from 'unreadable-identity' from
  // INSPECTOR_REQUEST_TIMEOUT and friends, and collapsing all of them to null
  // meant a refusal could never say WHY — a launch that timed out and a launch
  // whose process was already gone produced byte-identical operator output.
  // Callers that do not ask keep the original string|null contract.
  const detailed = options.withDetail === true;
  const answer = (identity, reason) => (detailed ? { identity, reason } : identity);
  if (!Number.isInteger(numeric) || numeric <= 0) return answer(null, 'invalid-pid');
  const nowMs = options.nowMs ?? Date.now();
  if (!options.forceRefresh) {
    const cached = cachedProcessIdentity(numeric, nowMs);
    if (cached !== undefined) return answer(cached, cached ? null : 'cached-negative');
  }
  const probe = await inspectProcessStart(numeric, options);
  const identity = rememberProcessIdentity(
    numeric,
    probe?.ok && probe.startedAt ? `${numeric}:${String(probe.startedAt).trim()}` : null,
    nowMs,
  );
  return answer(identity, identity ? null : (probe?.reason || 'probe-returned-no-identity'));
}

function timestampPrecisionMs(raw) {
  const fraction = String(raw).match(/\.(\d+)(?:Z|[+-]\d\d:?\d\d)?$/)?.[1]?.length || 0;
  if (fraction === 0) return 1_000;
  if (fraction === 1) return 100;
  if (fraction === 2) return 10;
  return 1;
}

export function normalizeProcessIdentity(identity, expectedPid = null) {
  if (identity == null || identity === '') return null;
  const value = String(identity).trim();
  const legacy = /^(\d+):(.*)$/.exec(value);
  const pid = legacy ? Number(legacy[1]) : Number(expectedPid);
  const raw = (legacy ? legacy[2] : value).trim();
  if (!Number.isInteger(pid) || pid <= 0 || !raw) return null;
  if (expectedPid != null && pid !== Number(expectedPid)) return { pid, kind: 'different_pid', value: raw, precisionMs: null };
  if (/^\d+$/.test(raw)) return { pid, kind: 'proc_ticks', value: BigInt(raw), precisionMs: null };
  const epochMs = Date.parse(raw);
  if (Number.isFinite(epochMs)) {
    return { pid, kind: 'epoch_ms', value: BigInt(Math.trunc(epochMs)), precisionMs: timestampPrecisionMs(raw) };
  }
  return null;
}

export function compareNormalizedProcessIdentities(expectedIdentity, observedIdentity, pid) {
  const expected = normalizeProcessIdentity(expectedIdentity, pid);
  const observed = normalizeProcessIdentity(observedIdentity, pid);
  if (!expected || !observed || expected.kind === 'different_pid' || observed.kind === 'different_pid') return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  if (expected.kind !== observed.kind) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  if (expected.kind === 'proc_ticks') {
    return expected.value === observed.value ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.PID_REUSED;
  }
  // Calendar-based sources do not all expose the same precision. Compare their
  // numeric epoch values using the coarser source's documented precision.
  const toleranceMs = Math.max(expected.precisionMs, observed.precisionMs) - 1;
  const delta = expected.value >= observed.value ? expected.value - observed.value : observed.value - expected.value;
  return delta <= BigInt(toleranceMs) ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.PID_REUSED;
}

export async function verifyProcessIdentity({
  pid,
  expectedStartedAt,
  expectedRegistrationToken,
  recordedAt = null,
  ...options
} = {}) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  // Tier 1 is valid only for this server boot: the registry is module-local and
  // every entry is fenced by the launch/run token plus the actual child handle.
  if (expectedRegistrationToken != null
    && liveRegisteredProcessHandle({ pid: numeric, registrationToken: expectedRegistrationToken })) {
    return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
  }

  // Tier 2 starts with the only conclusion kill(pid, 0) may authorize: ESRCH
  // proves absence. Success and EPERM both still require durable identity data.
  const killImpl = typeof options.killImpl === 'function' ? options.killImpl : process.kill.bind(process);
  try {
    killImpl(numeric, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return PROCESS_IDENTITY_RESULTS.DEAD;
    if (error?.code !== 'EPERM') return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  }
  if (!expectedStartedAt && !expectedRegistrationToken && recordedAt == null) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  const probe = await inspectProcessStart(numeric, options);
  // #8635 — a process created after the durable record that names its pid is a
  // reused number, whether or not a start stamp was ever stored for the run.
  if (probe?.ok && probe.startedAt && recordedAt != null
      && processCreatedAfterRecord(probe.startedAt, recordedAt)) {
    inspectionInvalidator(numeric, 'created-after-record');
    return PROCESS_IDENTITY_RESULTS.PID_REUSED;
  }
  // kill(pid, 0) and the start-identity inspection are two observations of a
  // moving process table. The pid can disappear between them (and Windows can
  // also answer the signal-0 probe optimistically). The inspector's explicit
  // not-found result is therefore positive absence evidence, not an
  // unavailable probe. Other inspector failures remain UNKNOWN and fail
  // closed at every destructive caller.
  if (!probe?.ok || !probe.startedAt) {
    if (probe?.reason === 'not-found') {
      inspectionInvalidator(numeric, 'process-not-found');
      return PROCESS_IDENTITY_RESULTS.DEAD;
    }
    return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  }
  // An unstamped accepted grant can use explicit not-found evidence above.
  // A present process still cannot be identified without a durable start stamp.
  if (!expectedStartedAt) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
  const result = compareNormalizedProcessIdentities(expectedStartedAt, `${numeric}:${String(probe.startedAt).trim()}`, numeric);
  if (result === PROCESS_IDENTITY_RESULTS.PID_REUSED) inspectionInvalidator(numeric, 'start-time-mismatch');
  return result;
}

// Compatibility adapters for callers that use the older result objects. They
// delegate to the typed authority and preserve on every uncertain outcome.
export async function compareProcessIdentity(pid, storedIdentity, options = {}) {
  const result = await verifyProcessIdentity({ pid, expectedStartedAt: storedIdentity, ...options });
  return result === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
    ? { verdict: 'alive', signal: 'pid-identity' }
    : { verdict: 'unknown', reason: result === PROCESS_IDENTITY_RESULTS.PID_REUSED ? 'pid-identity-replaced' : result === PROCESS_IDENTITY_RESULTS.DEAD ? 'pid-dead' : 'probe-unavailable' };
}

export async function compareExactRegisteredProcess(pid, storedIdentity, options = {}) {
  const result = await verifyProcessIdentity({ pid, expectedStartedAt: storedIdentity, ...options });
  if (result === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) return { verdict: 'alive', signal: 'pid-identity' };
  if (result === PROCESS_IDENTITY_RESULTS.DEAD) return { verdict: 'ended', reason: 'pid-absent' };
  if (result === PROCESS_IDENTITY_RESULTS.PID_REUSED) return { verdict: 'ended', reason: 'pid-identity-replaced' };
  return { verdict: 'unknown', reason: 'probe-unavailable' };
}

export async function isProcessIdentityLive(pid, identity, options = {}) {
  const result = await verifyProcessIdentity({ pid, expectedStartedAt: identity, ...options });
  return result !== PROCESS_IDENTITY_RESULTS.DEAD && result !== PROCESS_IDENTITY_RESULTS.PID_REUSED;
}

export const isProcessIdentityLiveAsync = isProcessIdentityLive;
