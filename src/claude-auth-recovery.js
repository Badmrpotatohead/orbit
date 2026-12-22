// Claude auth-loss recovery. All production status checks use the default configuration,
// just like queued runs, Agent Sessions and a normal terminal. Orbit never opens the
// operator's Claude credentials. The CLI owns renewal; retry and paused-state handling
// retain their existing per-row budgets and watch cadence.

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { providerCliCheckAdmission } from './provider-cli-check-policy.js';
import { classifyAuthProbe, runBoundedProbe } from './agent-harness-runtime.js';
import { LAUNCH_DEFERRAL_OPERATOR_THRESHOLD } from './launch-preflight-policy.js';

// The exact frame Claude prints when an interactive session has lost its
// credential. This is shared by the usage probe and the live PTY path: do not
// grow a second copy beside either consumer.
export const CLAUDE_AUTH_FAILURE_FRAME_PATTERNS = [
  /^API Error:\s*401\b.*(?:authentication|credentials)/i,
  /^Invalid authentication credentials\b/i,
  /^Login expired\b.*Please run\s+\/login\b/i,
  /^Please run\s+\/login\b/i,
];

export function isClaudeAuthFailureFrame(text) {
  const s = String(text || '');
  return s.split(/\r\n|\r|\n/).some((line) => {
    const frame = line.trim();
    return !!frame && CLAUDE_AUTH_FAILURE_FRAME_PATTERNS.some((re) => re.test(frame));
  });
}

// Broader recovery-only signatures include token-rotation and transport
// failures. The live stop path intentionally uses the precise frame above so
// ordinary output that happens to mention /login cannot stop a run.
export const CLAUDE_AUTH_LOSS_PATTERNS = [
  /\binvalid_token\b/i,
  /\binvalid_grant\b/i,
  /socket connection was closed unexpectedly/i,
  /oauth token (?:has )?(?:expired|revoked|been revoked|invalid)/i,
  /not logged in/i,
  /\bunauthorized\b/i,
];

export function isClaudeAuthLoss(text) {
  const s = String(text || '');
  if (!s) return false;
  return isClaudeAuthFailureFrame(s) || CLAUDE_AUTH_LOSS_PATTERNS.some((re) => re.test(s));
}

/**
 * What to do with a run that died on a login error (#7936).
 *
 *   - logged out (no usable file, or the CLI positively says so) → park with the sign-in
 *     instruction; the existing authDown watch resumes it once the login answers healthy.
 *   - unanswered (timeout / spawn error) → the same pause: it auto-resumes when answered.
 *   - logged in → restart, spending one of the row's existing automatic retries
 *     (`prompts.retries`). Once the row has used LAUNCH_DEFERRAL_OPERATOR_THRESHOLD of
 *     them — the existing per-row operator threshold the pre-claim deferral (#7935) uses —
 *     the run fails terminally with the sign-in instruction instead. That bounds a token
 *     the file says is fine but the server has revoked.
 */
export function planClaudeAuthLossRecovery({ login, retries = 0, budget = LAUNCH_DEFERRAL_OPERATOR_THRESHOLD } = {}) {
  const used = Math.max(0, Number(retries) || 0);
  if (!login?.healthy) return { action: 'park', reason: login?.reason || 'unknown', confirmed: login?.confirmedBad === true, retries: used, budget };
  if (used >= budget) return { action: 'fail', reason: 'auth-loss-restart-budget-exhausted', retries: used, budget };
  return { action: 'respawn', reason: login.reason, retries: used, budget };
}

/**
 * Build a recovery helper bound to a specific orbit dir / home dir.
 * @param {object} opts
 * @param {string} opts.orbitDir  — Orbit's per-machine state dir.
 * @param {string} opts.homedir   — user home (never opened for credentials).
 * @param {string|(()=>string)} [opts.claudeCommand] — Claude CLI for the shared-mode probe.
 * @param {({configDir}:{configDir:string|null})=>boolean|Promise<boolean>} [opts.authStatusProbe] —
 *   injectable login-status probe (tests): true logged in, false logged out, else unanswered.
 * @param {Function} [opts.spawnImpl] — child spawner handed to runBoundedProbe (tests).
 * @param {(msg:string)=>void} [opts.log]
 * @param {()=>number} [opts.now] — injectable clock (tests).
 */
export function makeClaudeAuthRecovery({
  orbitDir,
  homedir,
  claudeCommand = 'claude',
  authStatusProbe = null,
  spawnImpl = undefined,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  if (!orbitDir) throw new Error('makeClaudeAuthRecovery: orbitDir required');
  if (!homedir) throw new Error('makeClaudeAuthRecovery: homedir required');

  const statePath = join(orbitDir, 'claude-authdown-state.json');

  function _log(event, detail = {}) {
    const parts = [`event=${event}`, `at=${new Date(now()).toISOString()}`];
    for (const [k, v] of Object.entries(detail)) {
      if (v !== undefined && v !== null) parts.push(`${k}=${v}`);
    }
    try { log(`[claude-auth-recovery] ${parts.join(' ')}`); } catch { /* never throw from logging */ }
  }

  function _resolveClaudeCommand() {
    try {
      const value = typeof claudeCommand === 'function' ? claudeCommand() : claudeCommand;
      return String(value || 'claude');
    } catch {
      return 'claude';
    }
  }

  // One login-status question to the Claude CLI, read with classifyAuthProbe: only a
  // completed answer counts; a timeout, spawn error or statement-less exit is unanswered.
  // `configDir` is null: production checks always use the shared default configuration.
  // Asynchronous through runBoundedProbe — the harness readiness probe's bounded async
  // child with its existing 4 s budget — so a slow CLI never holds the main thread.
  async function _probeCliLogin(configDir, prefix) {
    const admission = providerCliCheckAdmission({ provider: 'claude' });
    if (!admission.allowed) {
      _log(`${prefix}-probe-paused`, { reason: 'sandbox-data' });
      return { healthy: false, confirmedBad: false, reason: 'sandbox-provider-checks-paused' };
    }
    const answer = (verdict) => ({
      healthy: verdict === 'authenticated',
      confirmedBad: verdict === 'unauthenticated',
      reason: verdict === 'authenticated' ? `${prefix}-healthy` : verdict === 'unauthenticated' ? `${prefix}-logged-out` : `${prefix}-probe-unanswered`,
    });
    if (typeof authStatusProbe === 'function') {
      try {
        const result = await authStatusProbe({ configDir });
        return answer(result === true ? 'authenticated' : result === false ? 'unauthenticated' : 'unknown');
      } catch (e) {
        _log(`${prefix}-probe-error`, { error: e?.code || e?.message || 'probe' });
        return { healthy: false, confirmedBad: false, reason: `${prefix}-probe-error` };
      }
    }

    const env = { ...process.env };
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.CLAUDE_CONFIG_DIR;

    // runBoundedProbe never rejects: spawn errors and timeouts come back as results.
    const probe = await runBoundedProbe(_resolveClaudeCommand(), ['auth', 'status', '--json'], {
      env, timeoutMs: 4000, ...(spawnImpl ? { spawnImpl } : {}),
    });
    // Measured 2026-10-01: a logged-out CLI exits 1 WITH {"loggedIn": false}; that
    // statement is a completed answer. Never log CLI output.
    let stated = null;
    try { const status = JSON.parse(String(probe?.stdout || '')); if (typeof status?.loggedIn === 'boolean') stated = status.loggedIn; } catch { /* no statement */ }
    if (probe.error && probe.code == null && !probe.timedOut) _log(`${prefix}-probe-error`, { error: 'spawn' });
    const { verdict } = stated !== null && !probe.timedOut
      ? classifyAuthProbe({ code: 0 }, stated)
      : classifyAuthProbe(probe, false);
    return answer(verdict);
  }

  /**
   * Is the login Orbit launches Claude with usable? Never refreshes anything: the Claude
   * CLI owns the shared login and its renewal.
   * @returns {Promise<{healthy:boolean, reason:string, confirmedBad?:boolean}>}
   */
  async function checkLogin({ caller = 'checkLogin', rowId = null } = {}) {
    if (!providerCliCheckAdmission({ provider: 'claude' }).allowed) {
      _log('credential-reread-paused', { caller, rowId, reason: 'sandbox-data' });
      return { healthy: false, confirmedBad: false, reason: 'sandbox-provider-checks-paused' };
    }
    try {
      return await _probeCliLogin(null, 'default-auth');
    } catch (e) {
      return { healthy: false, confirmedBad: false, reason: `io-error:${e.code || e.message}` };
    }
  }

  async function probeHealthy() {
    if (!providerCliCheckAdmission({ provider: 'claude' }).allowed) return false;
    return (await checkLogin({ caller: 'probeHealthy' })).healthy;
  }

  // A negative probe is not proof of logout: a CLI timeout or probe error is inconclusive.
  // Only explicit credential evidence can authorize a live-run stop.
  async function confirmAuthFailure() {
    const result = await checkLogin({ caller: 'confirmAuthFailure' });
    return { confirmed: result.confirmedBad === true, reason: result.reason };
  }

  // ── authDown "paused" state (survives runner restart) ───────────────────────
  function loadState() {
    try {
      if (existsSync(statePath)) return JSON.parse(readFileSync(statePath, 'utf8')) || {};
    } catch (e) {
      _log('state-read-error', { error: e.code || e.message });
    }
    return {};
  }

  function _writeState(state) {
    try {
      const tmp = `${statePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      renameSync(tmp, statePath); // atomic
    } catch (e) {
      _log('state-write-error', { error: e.code || e.message });
    }
  }

  function recordPaused(rowId, info = {}) {
    if (rowId == null) return;
    const state = loadState();
    state[String(rowId)] = { rowId, since: now(), ...info };
    _writeState(state);
    _log('paused-recorded', { rowId, slug: info.slug, reason: info.reason });
  }

  function clearPaused(rowId) {
    if (rowId == null) return;
    const state = loadState();
    if (state[String(rowId)]) {
      delete state[String(rowId)];
      _writeState(state);
      _log('paused-cleared', { rowId });
    }
  }

  function listPaused() {
    return Object.values(loadState()).filter((s) => s && s.rowId != null);
  }

  return {
    isClaudeAuthLoss,
    checkLogin,
    probeHealthy,
    confirmAuthFailure,
    recordPaused,
    clearPaused,
    listPaused,
    loadState,
    // exposed for diagnostics / tests
    paths: { statePath },
  };
}
