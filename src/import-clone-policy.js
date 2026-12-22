import { redactGitCredentials } from './redact.js';

const DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SECOND = 1_000;
const DEFAULT_LOW_SPEED_TIME_SECONDS = 300;
export const IMPORT_GITHUB_TOKEN_ENV = 'ORBIT_IMPORT_GITHUB_TOKEN';

// The git executor caps every job at 30s unless the caller says otherwise, which
// silently killed any import larger than a few hundred megabytes long before the
// stall detector below could judge it. Stall detection stays the real limiter —
// this ceiling only exists because the executor demands a finite number, so it is
// set far above any clone that is still moving bytes. A clone that genuinely
// stops transferring dies at lowSpeedTimeSeconds regardless.
export const IMPORT_CLONE_EXEC_TIMEOUT_MS = 4 * 60 * 60 * 1_000;

// Git invokes `!` credential helpers through its shell and appends the helper
// operation (`get`, `store`, or `erase`) as $1. The command line contains only
// this environment-variable name; the token itself remains out of argv.
const IMPORT_GITHUB_CREDENTIAL_HELPER = `!f() { if [ "$1" = get ]; then printf '%s\\n' 'username=x-access-token' "password=$${IMPORT_GITHUB_TOKEN_ENV}"; fi; }; f`;

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolve cross-node import clone stall detection.
 *
 * Config keys:
 *   settings.importCloneLowSpeedLimitBytesPerSecond
 *   settings.importCloneLowSpeedTimeSeconds
 * Environment overrides:
 *   ORBIT_IMPORT_CLONE_LOW_SPEED_LIMIT_BYTES_PER_SECOND
 *   ORBIT_IMPORT_CLONE_LOW_SPEED_TIME_SECONDS
 *
 * This deliberately has no total wall-clock timeout. Git aborts only when the
 * average transfer rate remains below the configured limit for the configured
 * interval, allowing large healthy repositories to clone for as long as needed.
 */
export function resolveImportClonePolicy(settings = {}, env = process.env) {
  return {
    lowSpeedLimitBytesPerSecond: positiveInteger(
      env.ORBIT_IMPORT_CLONE_LOW_SPEED_LIMIT_BYTES_PER_SECOND,
      positiveInteger(
        settings.importCloneLowSpeedLimitBytesPerSecond,
        DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SECOND,
      ),
    ),
    lowSpeedTimeSeconds: positiveInteger(
      env.ORBIT_IMPORT_CLONE_LOW_SPEED_TIME_SECONDS,
      positiveInteger(settings.importCloneLowSpeedTimeSeconds, DEFAULT_LOW_SPEED_TIME_SECONDS),
    ),
  };
}

export function buildImportCloneArgs(cloneUrl, importTempDir, policy, { authenticated = false } = {}) {
  const args = [
    '-c', `http.lowSpeedLimit=${policy.lowSpeedLimitBytesPerSecond}`,
    '-c', `http.lowSpeedTime=${policy.lowSpeedTimeSeconds}`,
  ];
  if (authenticated) {
    // Empty the user's configured helpers first so an unrelated helper cannot
    // persist or echo this one-shot token. The environment-backed helper then
    // answers only Git's credential `get` operation.
    args.push('-c', 'credential.helper=', '-c', `credential.helper=${IMPORT_GITHUB_CREDENTIAL_HELPER}`);
  }
  args.push('clone', stripImportCloneUrlCredentials(cloneUrl), importTempDir);
  return args;
}

export function stripImportCloneUrlCredentials(cloneUrl) {
  return String(cloneUrl || '').replace(/^(https:\/\/)[^\s/@]+@/i, '$1');
}

export function buildImportCloneEnv(token, env = process.env) {
  const cloneEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  if (token) cloneEnv[IMPORT_GITHUB_TOKEN_ENV] = String(token);
  else delete cloneEnv[IMPORT_GITHUB_TOKEN_ENV];
  return cloneEnv;
}

export function formatImportCloneFailure(cloneErr, { token = null, policy } = {}) {
  const rawReason = String(cloneErr?.stderr || cloneErr?.message || 'clone failed');
  const exactTokenRedacted = token ? rawReason.replaceAll(token, '***') : rawReason;
  const safeReason = redactGitCredentials(exactTokenRedacted).trim().slice(0, 300);
  const timedOut = cloneErr?.code === 'ETIMEDOUT'
    || cloneErr?.killed === true
    || /operation too slow|low speed|timed?\s*out|timeout/i.test(rawReason);

  if (timedOut) {
    // Two different clocks can end a clone, and reporting the wrong one sends
    // whoever reads this message hunting a stall that never happened. Git's own
    // low-speed abort names itself in stderr; anything else that killed the
    // process was the executor's wall-clock ceiling, so quote that ceiling.
    const stalled = /operation too slow|low speed/i.test(rawReason);
    if (stalled) {
      const seconds = positiveInteger(policy?.lowSpeedTimeSeconds, DEFAULT_LOW_SPEED_TIME_SECONDS);
      return `Clone timed out after ${seconds}s without sufficient transfer progress. Check the connection and retry. Git: ${safeReason}`;
    }
    const ceilingMs = positiveInteger(cloneErr?.timeout, IMPORT_CLONE_EXEC_TIMEOUT_MS);
    return `Clone was cut off after ${Math.round(ceilingMs / 1000)}s by the command time limit before it finished. Git: ${safeReason}`;
  }

  const rejected = /authentication failed|repository not found|could not read username|permission denied|access denied|http[^\n]*\b(?:401|403)\b|requested url returned error:\s*(?:401|403)/i.test(rawReason);
  if (rejected) {
    return `Clone rejected by the remote (repository access or authentication failed). Git: ${safeReason}`;
  }

  return `Clone failed. Git: ${safeReason}`;
}

export const IMPORT_CLONE_POLICY_DEFAULTS = Object.freeze({
  lowSpeedLimitBytesPerSecond: DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SECOND,
  lowSpeedTimeSeconds: DEFAULT_LOW_SPEED_TIME_SECONDS,
});
