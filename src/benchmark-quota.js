// #8683 — quota and setup failures are resumable instead of stalls.
//
// Job 152's Gemini rows reached "⚠ Individual quota reached. Please upgrade
// your subscription to increase your limits. Resets in 3h59m2s." and sat there
// until the 90 s stall detector called it "an unrecognized terminal screen".
// This module names that screen, checks the quota Orbit already holds before
// a row starts, and decides which harness/setup failures are retried inside
// the same job.

const USAGE_LIMIT_PATTERNS = [
  /quota (?:reached|exceeded|exhausted)/i,
  /(?:usage|rate|session|weekly|daily|5-hour|five-hour) limit (?:reached|exceeded|hit)/i,
  /hit (?:your|the) (?:usage |rate )?limit/i,
  /out of (?:credits|quota)/i,
  /upgrade your (?:subscription|plan) to increase your limits/i,
];

/** The usage-limit line on a terminal screen, with its reset hint, or null. */
export function detectUsageLimitScreen(screen) {
  const lines = String(screen || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(line))) continue;
    const reset = line.match(/resets? (?:in|at|on) ([^.]+)/i);
    return { line: line.replace(/^[^\w]+/, '').slice(0, 240), resetsIn: reset ? reset[1].trim() : null };
  }
  return null;
}

function windowExhausted(window) {
  if (!window || typeof window !== 'object') return false;
  const used = Number(window.usedPct);
  const remaining = Number(window.remainingPct);
  return (Number.isFinite(used) && used >= 100) || (Number.isFinite(remaining) && remaining <= 0);
}

function resetText(window) {
  if (window?.resetsInText) return window.resetsInText;
  const at = Number(window?.resetsAt);
  if (!Number.isFinite(at) || at <= 0) return null;
  return `resets ${new Date(at < 1e12 ? at * 1000 : at).toISOString()}`;
}

const QUOTA_ENTRY = Object.freeze({ claude: 'claude', codex: 'codex', agy: 'antigravity', grok: 'grok' });

/**
 * Whether the quota Orbit already holds (the same getQuotaData snapshot
 * orbit_usage_quota reads) says this runner's subscription is used up. Only a
 * fresh entry ('ok') with a window at 100% blocks; stale, unknown or
 * unconfigured entries never block a row (OpenCode reports only estimates).
 */
export function quotaBlockForRunner(runner, quota) {
  const key = QUOTA_ENTRY[String(runner || '').toLowerCase()];
  const entry = key && quota ? quota[key] : null;
  if (!entry || entry.status !== 'ok' || entry.stale === true) return null;
  const windows = [];
  if (key === 'antigravity') {
    for (const group of Object.values(entry.groups || {})) windows.push(['five-hour', group?.fiveHour], ['weekly', group?.weekly]);
  } else {
    windows.push(['five-hour', entry.fiveHour], ['seven-day', entry.sevenDay], ['weekly', entry.weekly]);
  }
  const hit = windows.find(([, window]) => windowExhausted(window));
  if (!hit) return null;
  const [name, window] = hit;
  const reset = resetText(window);
  return { window: name, resetsIn: reset,
    message: `The ${key} subscription's ${name} quota is used up${reset ? ` (${reset})` : ''}, so this row would stop at the usage-limit screen.` };
}

// ── In-job retries of setup and harness failures ──────────────────────────

export const AGENTIC_SETUP_RETRY_LIMIT = 1; // one more attempt, two in all

const RETRYABLE_SETUP_FAILURES = [
  /worktree creation failed/i,
  /could not resolve the benchmark worktree base commit|not at base_commit/i,
  /GROK_WORKSPACE_INVALID/,
  /agent diff capture (?:failed|was truncated)/i,
  /diff capture.*timed? ?out|timed out.*diff/i,
];

/**
 * A failure that says nothing about the model: the harness could not set the
 * run up, or the agent's terminal closed before it did anything. The closed-
 * terminal case retries only when the worktree is unchanged, so an agent that
 * worked and then quit is graded, not rerun.
 */
export function isRetryableSetupFailure(record) {
  if (!record || record.runReason === 'quota_exhausted') return false;
  const text = `${record.error || ''} ${record.terminalReason || ''}`;
  if (RETRYABLE_SETUP_FAILURES.some((pattern) => pattern.test(text))) return true;
  if (/closed its terminal without writing its answer file/i.test(text)) {
    return !record.diffCaptureError && !(record.diffBytes > 0) && !String(record.diff || '').trim();
  }
  return false;
}
