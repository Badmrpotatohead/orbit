import { StringDecoder } from 'node:string_decoder';

const DEFAULT_LOOP_PROBE_INTERVAL_MS = 25;
const DEFAULT_LOOP_HOLD_WARN_MS = 250;
const DEFAULT_SLOW_GIT_WARN_MS = 1000;
const PRE_PULL_OUTPUT_DECODE_CHUNK_BYTES = 64 * 1024;

// Absolute ceiling for how long any pre-pull git operation may hold the main
// event loop. Pre-pull git already executes inside the git worker pool, so the
// only work left on the loop is job admission and result handling. Anything at
// or beyond this ceiling means something synchronous crept back onto the hot
// path, and it is recorded as a breach rather than silently averaged away.
export const PRE_PULL_MAX_LOOP_HOLD_MS = 250;

const _loopHoldStats = {
  observations: 0,
  breaches: 0,
  maxLoopHoldMs: 0,
  lastBreach: null,
};

function nowMs() {
  return Date.now();
}

function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

export async function decodePrePullGitOutput(value) {
  if (typeof value === 'string') return value;
  let bytes;
  if (Buffer.isBuffer(value)) {
    bytes = value;
  } else if (value instanceof ArrayBuffer) {
    bytes = Buffer.from(value);
  } else if (ArrayBuffer.isView(value)) {
    bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  } else {
    return String(value ?? '');
  }
  if (bytes.length === 0) return '';

  const decoder = new StringDecoder('utf8');
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += PRE_PULL_OUTPUT_DECODE_CHUNK_BYTES) {
    const end = Math.min(bytes.length, offset + PRE_PULL_OUTPUT_DECODE_CHUNK_BYTES);
    chunks.push(decoder.write(bytes.subarray(offset, end)));
    if (end < bytes.length) await yieldEventLoop();
  }
  chunks.push(decoder.end());
  return chunks.join('');
}

export function prePullLoopHoldStats() {
  return { ..._loopHoldStats, ceilingMs: PRE_PULL_MAX_LOOP_HOLD_MS };
}

export function resetPrePullLoopHoldStats() {
  _loopHoldStats.observations = 0;
  _loopHoldStats.breaches = 0;
  _loopHoldStats.maxLoopHoldMs = 0;
  _loopHoldStats.lastBreach = null;
}

// Records one pre-pull observation against the ceiling. A breach is loud (its
// own log line and a durable counter) because the failure mode it guards is a
// multi-second renderer freeze, not a slow-but-yielding git call.
export function recordPrePullLoopHold(telemetry, { ceilingMs = PRE_PULL_MAX_LOOP_HOLD_MS, logFn = null } = {}) {
  const observed = Math.max(0, Number(telemetry?.maxLoopHoldMs) || 0);
  const ceiling = Number.isFinite(ceilingMs) && ceilingMs > 0 ? ceilingMs : PRE_PULL_MAX_LOOP_HOLD_MS;
  _loopHoldStats.observations += 1;
  if (observed > _loopHoldStats.maxLoopHoldMs) _loopHoldStats.maxLoopHoldMs = observed;
  const breached = observed >= ceiling;
  if (breached) {
    _loopHoldStats.breaches += 1;
    _loopHoldStats.lastBreach = {
      label: telemetry?.label || 'unknown',
      maxLoopHoldMs: observed,
      ceilingMs: ceiling,
      at: new Date().toISOString(),
    };
    logFn?.(`[pre-pull-git-attribution] LOOP-HOLD-BREACH label=${telemetry?.label || 'unknown'} maxLoopHoldMs=${observed} ceilingMs=${ceiling} totalMs=${telemetry?.totalMs ?? 'unknown'}`);
  }
  return breached;
}

export function createLoopLagProbe({ intervalMs = DEFAULT_LOOP_PROBE_INTERVAL_MS } = {}) {
  let last = nowMs();
  let maxLagMs = 0;
  const timer = setInterval(() => {
    const now = nowMs();
    const lag = now - last - intervalMs;
    last = now;
    if (lag > maxLagMs) maxLagMs = lag;
  }, intervalMs);
  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
      return Math.max(0, Math.round(maxLagMs));
    },
  };
}

export async function runPrePullGitWithAttribution({
  args,
  projectRoot,
  timeoutMs,
  label,
  spawnGit,
  logFn = null,
  trace = false,
  loopHoldWarnMs = DEFAULT_LOOP_HOLD_WARN_MS,
  slowGitWarnMs = DEFAULT_SLOW_GIT_WARN_MS,
  // Aliased: `maxLoopHoldMs` is also the name of the measured value below.
  maxLoopHoldMs: loopHoldCeilingMs = PRE_PULL_MAX_LOOP_HOLD_MS,
}) {
  const finalTimeout = (timeoutMs && timeoutMs > 0) ? timeoutMs : 45000;
  const queuedAt = nowMs();
  let spawnedAt = null;
  const probe = createLoopLagProbe();

  try {
    const r = await spawnGit({
      cmd: 'git',
      args,
      cwd: projectRoot,
      projectRoot,
      timeoutMs: finalTimeout,
      label,
      env: { GIT_TERMINAL_PROMPT: '0' },
      onSpawn: () => {
        spawnedAt = nowMs();
      },
    });
    const exitedAt = nowMs();
    // Worker MessagePort callbacks run on the main thread.  Always hand the
    // result to a later loop turn before telemetry or a caller can inspect it;
    // otherwise a burst of completed, contended Git children can chain their
    // result continuations into one long main-thread turn even though every
    // child process itself ran in the executor.
    await yieldEventLoop();
    const maxLoopHoldMs = probe.stop();
    const telemetry = {
      label: label || args.join(' '),
      totalMs: exitedAt - queuedAt,
      queueToSpawnMs: (spawnedAt || exitedAt) - queuedAt,
      spawnToExitMs: exitedAt - (spawnedAt || queuedAt),
      maxLoopHoldMs,
      timeoutMs: finalTimeout,
      status: r.code,
    };
    if (trace || telemetry.maxLoopHoldMs > loopHoldWarnMs || telemetry.totalMs > slowGitWarnMs) {
      logFn?.(`[pre-pull-git-attribution] label=${telemetry.label} status=${telemetry.status} totalMs=${telemetry.totalMs} queueToSpawnMs=${telemetry.queueToSpawnMs} spawnToExitMs=${telemetry.spawnToExitMs} maxLoopHoldMs=${telemetry.maxLoopHoldMs} timeoutMs=${telemetry.timeoutMs}`);
    }
    telemetry.ceilingMs = loopHoldCeilingMs;
    telemetry.loopHoldBreached = recordPrePullLoopHold(telemetry, { ceilingMs: loopHoldCeilingMs, logFn });
    // A breach means the loop was already starved. Hand control back before the
    // caller's continuation runs so one bad probe cannot chain into the next.
    if (telemetry.loopHoldBreached) await yieldEventLoop();
    return { status: r.code, stdout: r.stdout, stderr: r.stderr, telemetry };
  } catch (err) {
    const exitedAt = nowMs();
    // Keep failed worker completions on the same asynchronous handoff path as
    // successful ones.  A timeout storm must not make error handling the next
    // source of a main-thread burst.
    await yieldEventLoop();
    const maxLoopHoldMs = probe.stop();
    const telemetry = {
      label: label || args.join(' '),
      totalMs: exitedAt - queuedAt,
      queueToSpawnMs: (spawnedAt || exitedAt) - queuedAt,
      spawnToExitMs: exitedAt - (spawnedAt || queuedAt),
      maxLoopHoldMs,
      timeoutMs: finalTimeout,
      status: -1,
      error: String(err?.message || err),
    };
    logFn?.(`[pre-pull-git-attribution] label=${telemetry.label} status=-1 totalMs=${telemetry.totalMs} queueToSpawnMs=${telemetry.queueToSpawnMs} spawnToExitMs=${telemetry.spawnToExitMs} maxLoopHoldMs=${telemetry.maxLoopHoldMs} timeoutMs=${telemetry.timeoutMs} error=${telemetry.error.slice(0, 300)}`);
    telemetry.ceilingMs = loopHoldCeilingMs;
    telemetry.loopHoldBreached = recordPrePullLoopHold(telemetry, { ceilingMs: loopHoldCeilingMs, logFn });
    if (telemetry.loopHoldBreached) await yieldEventLoop();
    return { status: -1, stdout: '', stderr: telemetry.error, telemetry };
  }
}

export function createYieldToEventLoop() {
  return () => new Promise(resolve => setImmediate(resolve));
}

export function planSharedTreeLaunchInspection({ hasOtherLiveOwner = false } = {}) {
  if (hasOtherLiveOwner) {
    return {
      runPrePullSync: false,
      runDirtyStatus: false,
      reason: 'live_shared_worktree_owner',
    };
  }
  return {
    runPrePullSync: true,
    runDirtyStatus: true,
    reason: null,
  };
}

export function resolvePrePullFailurePolicy(queueRunnerSettings = {}) {
  return queueRunnerSettings?.prePullFailurePolicy === 'proceed-stale'
    ? 'proceed-stale'
    : 'hold';
}

export function buildPrePullStaleness({
  reason,
  behindCount = null,
  branch = null,
  upstream = null,
  policy = 'hold',
  detail = null,
  now = new Date().toISOString(),
} = {}) {
  const hasBehindCount = behindCount !== null && behindCount !== undefined && String(behindCount).trim() !== '';
  const parsedBehind = hasBehindCount ? Number(behindCount) : NaN;
  return {
    stale: true,
    reason: String(reason || 'unknown_pre_pull_failure'),
    distanceBehindUpstream: Number.isFinite(parsedBehind) && parsedBehind >= 0 ? parsedBehind : null,
    branch: branch || null,
    upstream: upstream || null,
    policy: policy === 'proceed-stale' ? 'proceed-stale' : 'hold',
    detail: detail ? String(detail).slice(0, 1000) : null,
    recordedAt: now,
  };
}

export function prePullPromptLabel(row, promptNumber = null) {
  const resolved = String(promptNumber || row?.prompt_number || row?.promptNumber || '').trim();
  return resolved ? `#${resolved}` : `q${row?.id ?? 'unknown'}`;
}

export function formatPrePullSkipError({ slug, promptLabel, staleness }) {
  const distance = staleness.distanceBehindUpstream == null
    ? 'unknown commits behind upstream'
    : `${staleness.distanceBehindUpstream} commit${staleness.distanceBehindUpstream === 1 ? '' : 's'} behind upstream`;
  return `Pre-pull ${promptLabel} skipped for ${slug}: reason=${staleness.reason}; distance=${distance}; policy=${staleness.policy}${staleness.detail ? `; detail=${staleness.detail}` : ''}`;
}

export function classifyPrePullGitFailure(result, fallbackReason) {
  const error = String(result?.stderr || result?.stdout || result?.telemetry?.error || '');
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(error)) return 'timeout';
  if (/could not resolve host|failed to connect|network is unreachable|connection (?:reset|refused)|TLS|SSL/i.test(error)) {
    return 'network_failure';
  }
  return fallbackReason;
}
