import { execGuardHealthInWorker } from './guard-health-probe.js';
import { spawnSync } from './instrumented-child-process.js';
import { LINKED_DEPENDENCY_MUTATION_LOSS } from './worktree-linked-dependencies.js';

export const DESTRUCTIVE_GUARD_STATUS = Object.freeze({
  ACTIVE: 'active',
  BLOCKED: 'blocked',
  DEAD: 'dead',
  UNCOVERED: 'uncovered',
});

const HIGH_RISK_TIERS = new Set(['high', 'ludicrous']);
const DEFAULT_TIMEOUT_MS = 4_000;

const PACKAGE_MANAGER_MUTATION_RE = /\b(?:npm|pnpm|yarn|bun)\b[^\r\n;&|]{0,120}\b(?:install|i|ci|add|remove|rm|uninstall|update|upgrade|up|rebuild)\b/i;
const NATIVE_REBUILD_RE = /\b(?:npx\s+)?electron-rebuild\b|\bnode-gyp\s+rebuild\b/i;
const DIRECT_NODE_MODULES_WRITE_RES = Object.freeze([
  /(?:>|>>)\s*["']?[^\r\n;&|]*\bnode_modules(?:[\\/]|\b)/i,
  /\b(?:cp|copy|move|mv|robocopy|xcopy|tee)\b[^\r\n;&|]*\bnode_modules(?:[\\/]|\b)/i,
  /\b(?:set-content|add-content|out-file|copy-item|move-item|new-item)\b[^\r\n;&|]*\bnode_modules(?:[\\/]|\b)/i,
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync)\b[^\r\n;]*\bnode_modules(?:[\\/]|\b)/i,
]);

/**
 * The agent types into a PTY, so Orbit cannot intercept every command its tool
 * children eventually execute. This prompt/command check is defense in depth,
 * not complete prevention. Pre-launch install routing remains the primary gate.
 * Deletion commands are deliberately absent: measured junction deletion does
 * not traverse the target; only git worktree removal requires separate authority.
 */
export function evaluateLinkedDependencyMutation({ command, dependencyModeEffective = 'none' } = {}) {
  if (String(dependencyModeEffective || '').trim().toLowerCase() !== 'link') {
    return Object.freeze({ guarded: false, blocked: false, reasonCode: null, mutationKind: null });
  }
  const text = String(command || '');
  const mutationKind = PACKAGE_MANAGER_MUTATION_RE.test(text) || NATIVE_REBUILD_RE.test(text)
    ? 'package-manager-mutation'
    : DIRECT_NODE_MODULES_WRITE_RES.some(pattern => pattern.test(text))
      ? 'direct-node-modules-write'
      : null;
  if (!mutationKind) {
    return Object.freeze({ guarded: true, blocked: false, reasonCode: null, mutationKind: null });
  }
  return Object.freeze({
    guarded: true,
    blocked: true,
    reasonCode: 'linked-dependency-mutation-blocked',
    mutationKind,
    irreversibleLoss: LINKED_DEPENDENCY_MUTATION_LOSS,
    error: `Linked dependency mutation blocked (${mutationKind}) to prevent ${LINKED_DEPENDENCY_MUTATION_LOSS}. Route this run through dependencyMode 'install'.`,
  });
}

function dependencyMutationPreflight({ dependencyModeEffective, promptContent, runner, sessionId, queueRowId }) {
  const decision = evaluateLinkedDependencyMutation({
    command: promptContent,
    dependencyModeEffective,
  });
  if (!decision.blocked) return null;
  return {
    allowed: false,
    status: DESTRUCTIVE_GUARD_STATUS.BLOCKED,
    health: 'active',
    coverage: 'pre-launch-prompt',
    warning: decision.error,
    reason: decision.error,
    reasonCode: decision.reasonCode,
    mutationKind: decision.mutationKind,
    irreversibleLoss: decision.irreversibleLoss,
    runner,
    sessionId,
    queueRowId,
  };
}

function defaultBinary() {
  return process.env.ORBIT_DCG_BINARY || (process.platform === 'win32' ? 'dcg.exe' : 'dcg');
}

function outputText(result) {
  return `${String(result?.stdout || '')}\n${String(result?.stderr || '')}`.trim();
}

function parseJsonOutput(result) {
  const raw = String(result?.stdout || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

const VERSION_RE = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/;

// q10727 / #6504 (2026-08-17) was destroyed — settled `guard_dead`, work never
// started — by ONE failed probe, while `dcg.exe --version` exited 0 by hand
// before and after, on the same runner, with the same DCG_NO_COLOR=1 env. The
// binary was fine; the probe was transient and load-correlated. A single probe
// is therefore evidence, never authority: it is retried, and a verified-good
// result inside the freshness window outranks a fresh transient failure.
const DEFAULT_HEALTH_RETRIES = 1;
const GUARD_HEALTH_GOOD_TTL_MS = 5 * 60_000;
// Launches frequently arrive in the same queue tick.  Retaining a short-lived
// health verdict avoids re-running the same external `dcg --version` probe for
// every row while preserving the existing longer last-known-good safety window.
const GUARD_PREFLIGHT_CACHE_TTL_MS = 60_000;
const lastKnownGoodGuardHealth = new Map();
const guardPreflightProbeCache = new Map();

function guardPreflightCacheKey({ binary = defaultBinary(), timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_HEALTH_RETRIES, cacheScope = '*' } = {}) {
  return `${cacheScope}\u0000${binary}\u0000${timeoutMs}\u0000${retries}`;
}

async function cachedGuardHealthAsync(healthOptions = {}) {
  // Injectable exec implementations are test/probe-specific and must not share
  // production cache entries.
  if (healthOptions.execFileImpl && healthOptions.cache !== true) return checkDestructiveGuardHealthAsync(healthOptions);
  const now = typeof healthOptions.now === 'function' ? healthOptions.now : Date.now;
  const key = guardPreflightCacheKey(healthOptions);
  const cached = guardPreflightProbeCache.get(key);
  const current = now();
  if (cached?.value && cached.expiresAt > current) return cached.value;
  if (cached?.flight) return cached.flight;
  const flight = checkDestructiveGuardHealthAsync(healthOptions)
    .then((value) => {
      // Cache only definitive healthy probes. A failure must be retried on the
      // next launch so a repaired guard is never hidden behind a stale refusal.
      if (value?.ok && value?.degraded !== true) {
        guardPreflightProbeCache.set(key, { value, expiresAt: now() + GUARD_PREFLIGHT_CACHE_TTL_MS });
      } else {
        guardPreflightProbeCache.delete(key);
      }
      return value;
    })
    .finally(() => {
      const currentEntry = guardPreflightProbeCache.get(key);
      if (currentEntry?.flight === flight) guardPreflightProbeCache.delete(key);
    });
  guardPreflightProbeCache.set(key, { flight });
  return flight;
}

export function clearDestructiveGuardPreflightCache() {
  guardPreflightProbeCache.clear();
}

/**
 * Separate every distinguishable cause. The old reason string collapsed
 * "empty output", "an error with an empty message", and "non-zero exit" into
 * the single word `invalid version output` — that ambiguity hid this bug for an
 * entire session.
 */
function guardProbeDiagnostics({ status, signal, error, stdout, stderr, elapsedMs, timedOut }) {
  const out = String(stdout || '');
  const err = String(stderr || '');
  const errorCode = typeof error?.code === 'string' ? error.code : null;
  const exitCode = Number.isInteger(status) ? status
    : Number.isInteger(error?.code) ? error.code
      : error ? null : 0;
  const killed = timedOut === true || error?.killed === true || signal === 'SIGTERM';
  const diagnostics = {
    exitCode,
    signal: signal || error?.signal || null,
    stdoutEmpty: out.trim().length === 0,
    stderrEmpty: err.trim().length === 0,
    stdoutChars: out.length,
    stderrChars: err.length,
    errorName: error?.name || null,
    errorCode,
    errorMessage: error?.message || null,
    timedOut: Boolean(killed && error),
    elapsedMs,
  };
  diagnostics.failureKind = errorCode === 'ENOENT' ? 'binary-missing'
    : diagnostics.timedOut ? 'timeout'
      : errorCode || (error && !Number.isInteger(error.code)) ? 'spawn-error'
        : Number.isInteger(exitCode) && exitCode !== 0 ? 'non-zero-exit'
          : diagnostics.stdoutEmpty && diagnostics.stderrEmpty ? 'empty-output'
            : 'unparseable-version';
  return diagnostics;
}

function guardProbeReason(d) {
  return `dcg health check failed (${d.failureKind}): exit=${d.exitCode ?? 'none'} signal=${d.signal || 'none'} `
    + `stdout=${d.stdoutEmpty ? 'empty' : `${d.stdoutChars} chars`} stderr=${d.stderrEmpty ? 'empty' : `${d.stderrChars} chars`} `
    + `error=${d.errorName || 'none'}/${d.errorCode ?? 'none'}${d.errorMessage ? `: ${d.errorMessage}` : ''} elapsedMs=${d.elapsedMs}`;
}

function guardProbeResult({ binary, checkedAt, stdout, stderr, ...rest }) {
  const text = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
  const diagnostics = guardProbeDiagnostics({ stdout, stderr, ...rest });
  if (diagnostics.failureKind !== 'unparseable-version' || !VERSION_RE.test(text)) {
    return { ok: false, binary, checkedAt, diagnostics, reason: guardProbeReason(diagnostics) };
  }
  return { ok: true, binary, checkedAt, version: text.match(VERSION_RE)?.[1] || null, diagnostics };
}

function rememberGuardHealth(binary, probe, now) {
  lastKnownGoodGuardHealth.set(binary, { version: probe.version, at: now() });
}

/**
 * A guard that was healthy ninety seconds ago, and is healthy when run by hand,
 * must not kill a queue row. A genuinely absent binary (ENOENT) is never
 * transient, so it is excluded and still refuses.
 */
function guardHealthAfterFailure({ binary, failure, now, goodTtlMs }) {
  const good = lastKnownGoodGuardHealth.get(binary);
  const ageMs = good ? now() - good.at : null;
  if (!good || failure.diagnostics?.failureKind === 'binary-missing' || ageMs > goodTtlMs) {
    return { ...failure, lastKnownGoodAgeMs: ageMs };
  }
  return {
    ok: true,
    binary,
    checkedAt: failure.checkedAt,
    version: good.version,
    degraded: true,
    lastKnownGoodAgeMs: ageMs,
    probeFailure: failure.diagnostics,
    reason: `dcg probe failed but a verified-good result from ${ageMs}ms ago stands: ${failure.reason}`,
  };
}

function probeGuardVersion({ binary, timeoutMs, spawnSyncImpl }) {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  let result;
  try {
    result = spawnSyncImpl(binary, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, DCG_NO_COLOR: '1' },
    });
  } catch (error) {
    return guardProbeResult({ binary, checkedAt, error, elapsedMs: Date.now() - startedAt });
  }
  return guardProbeResult({
    binary,
    checkedAt,
    status: result?.status,
    signal: result?.signal,
    error: result?.error,
    stdout: result?.stdout,
    stderr: result?.stderr,
    elapsedMs: Date.now() - startedAt,
  });
}

export function checkDestructiveGuardHealth({
  binary = defaultBinary(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnSyncImpl = spawnSync,
  retries = DEFAULT_HEALTH_RETRIES,
  now = Date.now,
  goodTtlMs = GUARD_HEALTH_GOOD_TTL_MS,
} = {}) {
  let failure = null;
  for (let attempt = 0; attempt <= Math.max(0, retries); attempt += 1) {
    const probe = probeGuardVersion({ binary, timeoutMs, spawnSyncImpl });
    if (probe.ok) {
      rememberGuardHealth(binary, probe, now);
      return probe;
    }
    failure = { ...probe, attempts: attempt + 1 };
    if (probe.diagnostics?.failureKind === 'binary-missing') break;
  }
  return guardHealthAfterFailure({ binary, failure, now, goodTtlMs });
}

export async function checkDestructiveGuardHealthAsync({
  binary = defaultBinary(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  execFileImpl = execGuardHealthInWorker,
  retries = DEFAULT_HEALTH_RETRIES,
  now = Date.now,
  goodTtlMs = GUARD_HEALTH_GOOD_TTL_MS,
} = {}) {
  let failure = null;
  for (let attempt = 0; attempt <= Math.max(0, retries); attempt += 1) {
    const probe = await new Promise((resolve) => {
      const checkedAt = new Date().toISOString();
      const startedAt = Date.now();
      execFileImpl(binary, ['--version'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, DCG_NO_COLOR: '1' },
      }, (error, stdout, stderr) => resolve(guardProbeResult({
        binary, checkedAt, error, stdout, stderr, elapsedMs: Date.now() - startedAt,
      })));
    });
    if (probe.ok) {
      rememberGuardHealth(binary, probe, now);
      return probe;
    }
    failure = { ...probe, attempts: attempt + 1 };
    if (probe.diagnostics?.failureKind === 'binary-missing') break;
  }
  return guardHealthAfterFailure({ binary, failure, now, goodTtlMs });
}

function guardPreflightVerdict({ health, tier, coverageActive, runner, sessionId, queueRowId }) {
  const coverage = coverageActive ? 'orbit-command' : 'agent-child-shells-uncovered';
  const attribution = { binary: health.binary, checkedAt: health.checkedAt, tier, runner, sessionId, queueRowId };
  if (!health.ok) {
    const failClosed = HIGH_RISK_TIERS.has(tier);
    return {
      allowed: !failClosed,
      status: DESTRUCTIVE_GUARD_STATUS.DEAD,
      health: 'dead',
      coverage,
      warning: failClosed
        ? `Destructive-command guard is unavailable; refusing ${tier}-tier agent launch.`
        : `UNGUARDED: destructive-command guard is unavailable (${health.reason}).`,
      reason: health.reason,
      version: null,
      probeFailure: health.diagnostics || null,
      probeAttempts: health.attempts || 1,
      lastKnownGoodAgeMs: health.lastKnownGoodAgeMs ?? null,
      ...attribution,
    };
  }
  const coverageWarning = coverageActive
    ? null
    : 'Guard binary is healthy, but this runner\'s internally spawned tool shells do not pass through Orbit\'s process APIs.';
  const warning = health.degraded
    ? `${coverageWarning || 'Guard binary is healthy.'} The latest probe failed (${health.probeFailure?.failureKind}); a verified-good result from ${health.lastKnownGoodAgeMs}ms ago is standing in.`
    : coverageWarning;
  return {
    allowed: true,
    status: coverageActive ? DESTRUCTIVE_GUARD_STATUS.ACTIVE : DESTRUCTIVE_GUARD_STATUS.UNCOVERED,
    health: 'active',
    coverage,
    warning,
    reason: warning,
    version: health.version,
    degraded: health.degraded === true,
    probeFailure: health.probeFailure || null,
    lastKnownGoodAgeMs: health.lastKnownGoodAgeMs ?? null,
    ...attribution,
  };
}

/** Diagnostic projection only. Never use these descriptions for authorization.
 * The live process map is the existing runtime-generation boundary: persisted
 * queue metadata alone cannot establish protection for a replacement process.
 * No version probe or caller-declared coverage is an invocation receipt.
 */
export function destructiveGuardDiagnostics({ guard = null, session = null, sessionId = null, queueRowId = null, harness = null } = {}) {
  const current = Boolean(guard && session && session.exitCode === null
    && session._destructiveCommandGuard === guard
    && sessionId != null && guard.sessionId === sessionId
    && guard.queueRowId === queueRowId
    && guard.runner === session.runner
    && (guard.nodeId == null || guard.nodeId === session.nodeId));
  let message;
  if (!guard) {
    message = 'Command-checking evidence is unavailable for this session.';
  } else if (!current) {
    message = 'Protection status not confirmed for this runtime. The stored evidence is historical or belongs to another session; it does not establish current or remote protection.';
  } else if (guard.coverage === 'pre-launch-prompt') {
    message = 'The pre-launch prompt was checked for linked dependency mutations. This does not establish command interception.';
  } else {
    message = guard.health === 'dead'
      ? `Command-checking binary is unavailable or unhealthy. ${guard.warning || guard.reason || ''}`
      : guard.degraded
        ? `Binary health uses an earlier verified-good probe; the latest probe failed. ${guard.warning || ''}`
        : guard.health === 'active' ? 'Command-checking binary is healthy.' : 'Command-checking binary health is unverified.';
    message += guard.coverage === 'orbit-command'
      ? ' Orbit command wiring is declared by the caller; no guarded invocation is recorded for this session.'
      : ' This runner declares its agent tool-shell descendants uncovered by Orbit command checking. Hook state and guarded invocations inside this agent have not been verified.';
  }
  const sandboxMessage = !current && harness
    ? 'Stored sandbox configuration is historical or unattributed to this runtime. Current and remote containment are unverified.'
    : harness?.sandboxSupport === 'unsupported'
      ? `OS sandbox is unsupported on the recorded ${harness.sandboxPlatform || 'runner'} platform. Configuration does not establish containment.`
      : harness?.sandboxMode
        ? `Sandbox configuration: ${harness.sandboxMode}. Activation and filesystem/network containment have not been observed for this session.`
        : 'Sandbox activation and filesystem/network containment evidence are unavailable for this session.';
  return {
    guardMessage: `${message} Command checking and sandbox containment are separate; uncovered descendants may still have sandbox constraints.`,
    guardEvidence: guard ? {
      basis: guard.coverage === 'pre-launch-prompt' ? 'pre-launch-prompt-check' : 'binary-version-probe',
      binary: guard.binary || null,
      checkedAt: guard.checkedAt || null,
      runner: guard.runner || null,
      sessionId: guard.sessionId ?? null,
      queueRowId: guard.queueRowId ?? null,
      declaredBoundary: guard.coverage || null,
      currentSession: current,
      hookState: 'unverified',
      invocationEvidence: 'unverified',
      // These owners emit no node or process-generation identifier. Do not
      // synthesize one from the operator's machine or the current queue row.
      nodeId: guard.nodeId ?? null,
    } : null,
    sandboxMessage,
  };
}

export function preflightDestructiveGuard({
  complexity = 'medium',
  runner = 'unknown',
  sessionId = null,
  queueRowId = null,
  interceptionMode = 'agent-child-shells-uncovered',
  dependencyModeEffective = 'none',
  promptContent = '',
  healthOptions = {},
} = {}) {
  const dependencyRefusal = dependencyMutationPreflight({
    dependencyModeEffective, promptContent, runner, sessionId, queueRowId,
  });
  if (dependencyRefusal) return dependencyRefusal;
  const tier = String(complexity || 'medium').toLowerCase();
  return guardPreflightVerdict({
    health: checkDestructiveGuardHealth(healthOptions),
    tier,
    coverageActive: interceptionMode === 'orbit-command',
    runner,
    sessionId,
    queueRowId,
  });
}

export async function preflightDestructiveGuardAsync({
  complexity = 'medium',
  runner = 'unknown',
  sessionId = null,
  queueRowId = null,
  interceptionMode = 'agent-child-shells-uncovered',
  dependencyModeEffective = 'none',
  promptContent = '',
  // A runner/project scope avoids coupling cache invalidation between distinct
  // launch routes while still single-flighting repeated queue ticks.
  projectSlug = null,
  healthOptions = {},
} = {}) {
  const dependencyRefusal = dependencyMutationPreflight({
    dependencyModeEffective, promptContent, runner, sessionId, queueRowId,
  });
  if (dependencyRefusal) return dependencyRefusal;
  const tier = String(complexity || 'medium').toLowerCase();
  return guardPreflightVerdict({
    health: await cachedGuardHealthAsync({
      ...healthOptions,
      cacheScope: `${projectSlug || '*'}:${runner || 'unknown'}`,
    }),
    tier,
    coverageActive: interceptionMode === 'orbit-command',
    runner,
    sessionId,
    queueRowId,
  });
}

export function evaluateDestructiveCommand({
  command,
  runner = 'unknown',
  sessionId = null,
  queueRowId = null,
  promptNumber = null,
  binary = defaultBinary(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnSyncImpl = spawnSync,
} = {}) {
  const attribution = { runner, sessionId, queueRowId, promptNumber };
  if (typeof command !== 'string' || !command.trim()) {
    return {
      allowed: false,
      guardFailure: true,
      error: 'Destructive-command guard received an empty command.',
      attribution,
    };
  }

  let result;
  try {
    result = spawnSyncImpl(binary, ['test', '--robot', command], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, DCG_NO_COLOR: '1', DCG_ROBOT: '1' },
    });
  } catch (error) {
    return {
      allowed: false,
      guardFailure: true,
      error: `Destructive-command guard execution failed: ${error?.message || error}`,
      attribution,
    };
  }

  const decision = parseJsonOutput(result);
  if (result?.error || !decision || !['allow', 'deny'].includes(decision.decision)) {
    return {
      allowed: false,
      guardFailure: true,
      error: `Destructive-command guard returned an invalid decision: ${result?.error?.message || outputText(result) || `exit ${result?.status ?? 'unknown'}`}`,
      attribution,
    };
  }

  if (decision.decision === 'deny' || result.status === 1) {
    return {
      allowed: false,
      blocked: true,
      guardFailure: false,
      error: `Command blocked by destructive-command guard${decision.rule_id ? ` (${decision.rule_id})` : ''}: ${decision.reason || 'destructive command denied'}`,
      decision,
      attribution,
      evidenceDescription: 'dcg returned a denial for this one supplied command. This is not proof of descendant interception or sandbox containment.',
    };
  }

  if (result.status !== 0) {
    return {
      allowed: false,
      guardFailure: true,
      error: `Destructive-command guard failed closed with exit ${result.status}.`,
      decision,
      attribution,
    };
  }

  return {
    allowed: true, blocked: false, guardFailure: false, decision, attribution,
    evidenceDescription: 'dcg returned a policy decision for this one supplied command. This is not proof of command execution, descendant interception, or sandbox containment.',
  };
}

export function startDestructiveGuardHealthMonitor({
  intervalMs = 30_000,
  healthOptions = {},
  shouldContinue = () => true,
  onFailure = () => {},
  checkHealth = checkDestructiveGuardHealthAsync,
} = {}) {
  let stopped = false;
  let failureReported = false;
  let checking = false;
  const tick = async () => {
    if (stopped || checking) return;
    if (!shouldContinue()) {
      stopped = true;
      clearInterval(timer);
      return;
    }
    checking = true;
    try {
      const health = await checkHealth(healthOptions);
      if (stopped || !shouldContinue()) return;
      if (!health.ok && !failureReported) {
        failureReported = true;
        onFailure(health);
      } else if (health.ok) {
        failureReported = false;
      }
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(tick, Math.max(5, intervalMs));
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
